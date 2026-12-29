#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import { constants as osConstants, homedir } from "node:os";
import { appendFileSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { ConfigError } from "../config/schema.ts";
import { findMainCheckout } from "../config/checkout.ts";
import { configureCheck, hookLine, inMainCheckout } from "../configure/surface.ts";
import { loadConfig } from "../config/load.ts";
import { detect } from "../multirepo/detect.ts";
import { clone } from "../multirepo/clone.ts";
import { commit, validateDocsHome } from "../multirepo/commit.ts";
import { WorkspacePlanSchema } from "../multirepo/schema.ts";
import type { BugReportInput } from "../bugreport/report.ts";
import { costRows, costTable, type CostBy } from "../costs/table.ts";
import { tune } from "../budget/tune.ts";
import { tuneTable } from "../budget/table.ts";
import { dispatch, RoutingError, UsageError, runsDir, budgetRefresherFor, type Ctx } from "../dispatch/launch.ts";
import { resume } from "../dispatch/resume.ts";
import { status } from "../dispatch/status.ts";
import { stop } from "../dispatch/stop.ts";
import { wait } from "../dispatch/wait.ts";
import { answer, InboxError, presentInbox, readInbox, send } from "../inbox/inbox.ts";
import { controllerCheckout } from "../inbox/controller.ts";
import { MuxUnavailable, type Multiplexer } from "../mux/mux.ts";
import { attemptMux, noticeBody } from "../mux/agent-notify.ts";
import { runStdio } from "../mcp/server.ts";
import { runWorkerStdio } from "../mcp/worker.ts";
import { createDaemon } from "../mcp/daemon.ts";
import { daemonHostDefaults, ensureMcpDaemon } from "../mcp/daemon-lifecycle.ts";
import { portsFor } from "../ports/assign.ts";
import { envVar } from "../ports/envfile.ts";
import type { PortProbe } from "../ports/probe.ts";
import { prCreate } from "../pr/create.ts";
import { prMerge } from "../pr/merge.ts";
import { prRerun } from "../pr/rerun.ts";
import { prClient } from "../pr/github-pr.ts";
import { poll } from "../pr/poll.ts";
import { startWatch } from "../pr/watch.ts";
import { queueDequeue, queueEnqueue, queueNext, queueResume, queueStatus, queueUpdate, queueWait } from "../queue/ops.ts";
import { renderQueueStatus } from "../queue/render.ts";
import { runQueueDriver } from "../queue/driver.ts";
import { listFeatures } from "../config/features.ts";
import type { QueueState } from "../store/store.ts";
import { liveWorkerAttempt } from "../dispatch/live.ts";
import { runAttempt } from "../runner/run.ts";
import { adopt as adoptLease, release as releaseLease, type LeaseDeps } from "../lease/db.ts";
import { claudeConfigDir, leaseDbPath } from "../config/home.ts";
import { claudeSessionIdFor } from "../session/claude-session.ts";
import { bootId, procStart, readMounts } from "../runner/procs.ts";
import { leaseWait } from "../lease/wait.ts";
import { openStore } from "../store/sqlite.ts";
import type { Store } from "../store/store.ts";
import { requireTracker } from "../tracker/select.ts";
import { requireDraftSupport, requireMethod } from "../tracker/links.ts";
import { KINDS, TrackerError, TrackerUnavailable, type Link, type Priority, type Severity, type TicketDraft, type TicketKind } from "../tracker/tracker.ts";
import { HEALTH_TIMEOUT_MS } from "../routing/settle.ts";
import { realHostProbe } from "../routing/probe.ts";
import type { WorkerLeaseDeps } from "../mcp/worker.ts";
import type { ControllerLeaseDeps } from "../mcp/tools.ts";
import { PROFILE_MIN_SAMPLES } from "../lease/profile.ts";
import type { ExplicitKind, HistoryReader } from "../lease/size.ts";
import { profileKey } from "../lease/command-key.ts";
import { recentSamples } from "../lease/db.ts";
import { controllerSizeReader, productionLeaseDeps } from "../lease/controller-deps.ts";
import { resolveToken } from "../inbox/tokens.ts";
import { runtimeFor } from "../runtimes/index.ts";
import { isDirty } from "../worktree/worktree.ts";
import { relinkWorktree, startWork } from "../worktree/manage.ts";
import { serve, serveForeground, serveProxy, stopServe, runServe, runProxy } from "../serve/lifecycle.ts";
import { closeServeHostWithin, createServeHost, SERVE_HOST_SHUTDOWN_MS, type ServeHostClient } from "../serve/host.ts";
import { ensureServeHost, serveHostDefaults } from "../serve/host-lifecycle.ts";
import { openPage, type OpenTarget } from "../serve/open.ts";
import { hasDisplay, systemOpener } from "../serve/opener.ts";
import { expandEnvFile } from "../serve/expand.ts";
import { taskItemsSchema } from "../tasks/schema.ts";
import { addTask, closeTree, createTree, listTrees, presentUpdatedTask, readTree, TaskError, updateTask, WAKING, type Item, type TaskPatch } from "../tasks/tree.ts";
import { renderChecklist } from "../tasks/view.ts";
import { UxError, validSlug } from "../ux/paths.ts";
import { runUx } from "./ux.ts";
import { isCommand, parseCommand, parseMux, parseNumber, parseTags, USAGE } from "./args.ts";
import { buildCtx as baseBuildCtx } from "./context.ts";
import { FeatureError } from "../feature/ref.ts";
import { startFeature } from "../feature/start.ts";
import { finishFeature } from "../feature/finish.ts";
import { readBuildStamp, staleBuildCheck, STALE_WATCH_MESSAGE } from "../build-stamp.ts";
import { subscriptions } from "../routing/rotate.ts";
import { featureApprove, featureCheck, featureGate, featureGateAsk, featureGateVerdict, featureNew, featureResolve, featureSignoff, featureSignoffOpen, featureSignoffSheet, featureStage, featureUxStart } from "../feature/surface.ts";
import { GateError, serializeGateError } from "../feature/gate-error.ts";
import { revisionHash } from "../feature/gate-doc.ts";
import { docType } from "../feature/doc.ts";

import { buildDeps } from "../session/deps.ts";
import { kickoff } from "../session/kickoff.ts";
import { restart } from "../session/restart.ts";
import { wrapupFinalize, wrapupPrepare, wrapupSummary } from "../session/wrapup.ts";
import type { OutcomeInput } from "../session/wrapup.ts";
import { sampleCommand, writeSampleArtifact } from "../runner/sample.ts";
import { createLinuxReader } from "../runner/sample-linux.ts";
import { createDarwinReader } from "../runner/sample-darwin.ts";
import { runLeaseExec, defaultLeaseExecRuntime } from "../lease/exec.ts";
import { execLeasePriority } from "../lease/priority.ts";
import { configuredCommands } from "../lease/match.ts";
import { appendBypassEvent } from "../lease/coverage.ts";
import type { LoadObservation } from "../lease/load-verdict.ts";

export { baseBuildCtx as buildCtx };

function appendLoadObservation(path: string, observation: LoadObservation): void {
  mkdirSync(dirname(path), { recursive: true });
  let entries: LoadObservation[] = [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (Array.isArray(parsed)) entries = parsed as LoadObservation[];
  } catch { /* Missing or malformed trails start a new array. */ }
  entries.push(observation);
  const tmp = `${path}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(entries), { mode: 0o600 });
    renameSync(tmp, path);
  } catch (error) { try { unlinkSync(tmp); } catch {} throw error; }
}

export type IO = {
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: Record<string, string>;
  cwd: string;
  ports?: PortProbe;
  /** In-process serve host for callers that already own one. */
  serveHost?: ServeHostClient;
  /** A ready multiplexer for `feature start` and `finish`, in place of the configured one (tests). */
  mux?: Multiplexer;
  /** Where `--brief -` reads; defaults to process.stdin. */
  stdin?: NodeJS.ReadableStream;
  /** Injected browser dependencies for `open` (tests). */
  opener?: (url: string) => Promise<boolean>;
  hasDisplay?: boolean;
};

const OK = 0;
const ERROR = 1;
const USAGE_ERR = 2;
const PENDING = 3;
const QUESTIONS = 4;
const TASKS = 5;

const json = (io: IO, v: unknown) => void io.stdout.write(JSON.stringify(v) + "\n");

function joinWords(values: string[]): string {
  if (values.length < 2) return values[0] ?? "";
  return `${values.slice(0, -1).join(", ")} and ${values.at(-1)}`;
}

function renderWorkspaceDetect(cwd: string, result: ReturnType<typeof detect>): string {
  const lines: string[] = ["services:"];
  for (const service of result.services) {
    lines.push(`  ${service.path}  ${service.configured ? "configured" : "unconfigured"}`);
    if (service.confirmedRecipe) {
      lines.push("    recipe: already confirmed in workspace.yml");
    } else if (service.proposedRecipe) {
      const recipe = service.proposedRecipe;
      const commands = ["start", "stop", "health"].filter((field) => recipe[field as "start" | "stop" | "health"] !== undefined);
      const incomplete = recipe.start === undefined ? " (incomplete: no start)" : "";
      const commandText = commands.length ? `: ${commands.join(", ")}` : "";
      const ports = recipe.ports.length ? `ports ${recipe.ports.join(", ")}` : "no ports";
      lines.push(`    recipe proposed${incomplete}${commandText}; ${ports}; width ${recipe.width}; RSS ${recipe.rssBytes / (1024 * 1024)} MiB`);
      for (const source of recipe.sources) {
        if (source.fields.length === 0) continue;
        const fields = ["start", "stop", "health", "ports"].filter((field) => source.fields.includes(field as typeof source.fields[number]));
        lines.push(`      ${joinWords(fields)} from ${source.file}`);
      }
      for (const note of recipe.notes) lines.push(`      note: ${note}`);
    } else {
      lines.push("    recipe: none (no supported source found)");
    }
  }
  lines.push("");
  lines.push("skipped (not a git repository):");
  for (const path of result.skipped) lines.push(`  ${path}`);
  lines.push("");
  lines.push("order:");
  result.order.forEach((path, index) => {
    lines.push(`  ${index + 1}. ${path}`);
    for (const edge of result.edges) {
      if (edge.from === path) lines.push(`     depends on ${edge.to} (${edge.reason})`);
    }
  });
  lines.push("");
  lines.push(result.cycle.length ? `cycle: ${result.cycle.join(", ")}` : "cycle: (none)");
  lines.push("");
  lines.push("order conflicts:");
  if (result.orderConflicts.length === 0) {
    lines.push("  (none)");
  } else {
    for (const conflict of result.orderConflicts) lines.push(`  ${conflict.from} -> ${conflict.to}: ${conflict.reason}`);
  }
  lines.push("");
  const docsHomeRel = relative(cwd, result.docsHome) || ".";
  lines.push(`docs_home: ${docsHomeRel}/`);
  lines.push("");
  lines.push("Nothing was written. Use /maestro:configure to review and confirm recipes.");
  lines.push("Use --json for the DetectResult fields, including proposedRecipe.sources and notes.");
  return lines.join("\n") + "\n";
}

function renderGate(result: Awaited<ReturnType<typeof featureGate>>): string {
  if (result.action === "approved" && result.already_approved)
    return "ACTION: approved\nSTATUS: Approved\nRESULT: already approved; no new verdict, audit rewrite, or approval commit\n";
  if (result.action === "pre_opt_in_ask") {
    const stageName = result.stage === "plan" ? "plan" : result.stage === "hld" ? "architecture" : "QA plan";
    return [`ACTION: pre_opt_in_ask`, `ENTRY REASON: ${result.entry_reason}`, `READY AT: ${result.ready_at}`,
      `OPTED IN AT: ${result.opted_in_at}`, `REVISION HASH: ${result.revision_hash}`, `CRITIC: not started`,
      `NEXT: show the ${stageName} to the person and ask for approval or changes`].join("\n") + "\n";
  }
  const next = result.action === "wait" ? `maestro wait ${result.critic_run_id}, then run maestro feature gate ${result.path}`
    : result.action === "revise" ? `revise ${result.path}, then call feature gate again`
    : result.action === "approved" ? `maestro feature approve ${result.path}`
    : result.action === "escalate" ? `present the summary to the person, then record their decision with feature gate-verdict ${result.path}`
    : result.action === "human_path" ? "present the revised document to the person; do not launch a critic"
    : `resubmit ${result.path} for review`;
  const lines = [`ACTION: ${result.action}`, `NEXT: ${next}`, `FEATURE: ${result.feature_key}`, `STAGE: ${result.stage}`,
    `REVISION: sha256:${result.revision_hash}`, `ROUNDS: ${result.round_count} of 3`];
  if (result.action === "wait") lines.push(`CRITIC RUN: ${result.critic_run_id}`);
  if (result.action === "revise") {
    lines.push("BLOCKING FINDINGS:", ...result.blocking_findings.map(f => `  - [blocking: ${f.reason}] ${f.text}`));
    if (result.failure_reason) lines.push(`FAILURE REASON: ${result.failure_reason}`);
  }
  if (result.action === "approved") {
    if (result.strongest_objection) lines.push(`STRONGEST OBJECTION: ${result.strongest_objection}`);
    if (result.same_runtime) lines.push("SAME RUNTIME: yes — critic and author used the same runtime");
  }
  if (result.action === "escalate") lines.push(`AUTHOR POSITION: ${result.author_position}`, `CRITIC POSITION: ${result.critic_position}`,
    ...result.open_blocking_findings.map(f => `OPEN BLOCKING FINDING: ${f}`), `STRONGEST OBJECTION: ${result.strongest_objection}`);
  if (result.action === "human_path") lines.push(`ENTRY REASON: ${result.entry_reason}`);
  if (result.action === "resubmit") lines.push(`PREVIOUS REVISION: sha256:${result.previous_revision_hash}`);
  return lines.join("\n") + "\n";
}

function renderGateAsk(result: Awaited<ReturnType<typeof featureGateAsk>>): string {
  return `FEATURE: ${result.feature_key}\nSTAGE: ${result.stage}\nPATH: ${result.path}\nREVISION: sha256:${result.revision_hash}\nRECORDED: ${result.recorded ? "yes" : "no"}\n`;
}

function leaseBusyDiagnostic(io: IO): void {
  const dbPath = leaseDbPath(io.env, homedir);
  io.stderr.write(`maestro: lease database ${dbPath} remained busy beyond the 5s retry budget; inspect for another active Maestro process, then retry dispatch.\n`);
}

function leaseWaitDiagnostic(io: IO, value: unknown): void {
  if (!value || typeof value !== "object" || !("result" in value) || value.result !== "lease wait exceeded" ||
      !("run_id" in value) || typeof value.run_id !== "string" || !("lease_wait_s" in value) || typeof value.lease_wait_s !== "number") return;
  io.stderr.write(`Run ${value.run_id} failed: lease wait exceeded after ${value.lease_wait_s.toFixed(1)}s. Increase lease_max_wait_s or stop dispatching while host capacity is occupied.\n`);
}

async function readAll(s: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of s) chunks.push(typeof c === "string" ? Buffer.from(c) : (c as Buffer));
  return Buffer.concat(chunks).toString("utf8");
}

/** Read a file, stdin, or inline text from a pair of flags. */
async function textOf(io: IO, cwd: string, v: Record<string, unknown>, flag: "brief" | "body"): Promise<string> {
  const file = v[flag] as string | undefined;
  const text = v[`${flag}-text`] as string | undefined;
  if ((file === undefined) === (text === undefined)) throw new UsageError(`give exactly one of --${flag} FILE, --${flag} -, --${flag}-text TEXT`);
  if (text !== undefined) return text;
  if (file === "-") return readAll(io.stdin ?? process.stdin);
  try {
    return readFileSync(resolve(cwd, file!), "utf8");
  } catch (e) {
    throw new UsageError(`cannot read ${flag} ${file}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

const briefOf = (io: IO, cwd: string, v: Record<string, unknown>) => textOf(io, cwd, v, "brief");

async function promptOf(io: IO, cwd: string, v: Record<string, unknown>): Promise<string> {
  const inline = v.prompt as string | undefined;
  const file = v["prompt-file"] as string | undefined;
  if ((inline === undefined) === (file === undefined)) throw new UsageError("give exactly one of --prompt TEXT, --prompt -, --prompt-file F");
  if (inline === "-") return readAll(io.stdin ?? process.stdin);
  if (inline !== undefined) return inline;
  try { return readFileSync(resolve(cwd, file!), "utf8"); }
  catch (e) { throw new UsageError(`cannot read prompt ${file}: ${e instanceof Error ? e.message : String(e)}`); }
}

/** `--text T` or `--file F`; exactly one. */
async function messageTextOf(cwd: string, v: Record<string, unknown>): Promise<string> {
  const file = v.file as string | undefined;
  const text = v.text as string | undefined;
  if ((file === undefined) === (text === undefined)) throw new UsageError("give exactly one of --text T, --file F");
  if (text !== undefined) return text;
  try {
    return readFileSync(resolve(cwd, file!), "utf8");
  } catch (e) {
    throw new UsageError(`cannot read ${file}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** Exit 1 unless the run finished `done`. */
const reportCode = (r: { status: string }): number => (r.status === "done" ? OK : ERROR);

function issueKind(value: unknown): TicketKind {
  if (typeof value !== "string" || !KINDS.includes(value as TicketKind)) throw new UsageError(`bad --kind ${String(value)}; use ${KINDS.join(", ")}`);
  return value as TicketKind;
}

function issueSeverity(value: unknown, allowNone = false): Severity | null | undefined {
  if (value === undefined) return undefined;
  if (allowNone && value === "none") return null;
  if (typeof value !== "string" || !/^[0-3]$/.test(value)) throw new UsageError(`bad --severity ${String(value)}; use 0, 1, 2, 3${allowNone ? " or none" : ""}`);
  return Number(value) as Severity;
}

function issuePriority(value: unknown, allowNone = false): Priority | null | undefined {
  if (value === undefined) return undefined;
  if (allowNone && value === "none") return null;
  if (typeof value !== "string" || !/^[0-3]$/.test(value)) throw new UsageError(`bad --priority ${String(value)}; use 0, 1, 2, 3${allowNone ? " or none" : ""}`);
  return Number(value) as Priority;
}

function issueState(value: unknown, allowAll = false): "open" | "closed" | "all" | undefined {
  if (value === undefined) return undefined;
  if (value === "open" || value === "closed" || (allowAll && value === "all")) return value;
  throw new UsageError(`bad --state ${String(value)}; use open, closed${allowAll ? " or all" : ""}`);
}

async function configCheck(io: IO): Promise<number> {
  const ctx = baseBuildCtx(io.cwd, io.env, "none");
  try {
    const { cfg, probe } = ctx;
    const tiers = [];
    for (const t of cfg.tiers) {
      let reachable = probe.onPath(t.runtime);
      let reason: string | null = reachable ? null : `${t.runtime} is not on PATH`;
      if (reachable && t.health !== undefined && !(await probe.healthy(t.health, HEALTH_TIMEOUT_MS))) {
        reachable = false;
        reason = `${t.health} is not healthy`;
      }
      tiers.push({ name: t.name, runtime: t.runtime, reachable, reason });
    }
    const accesses = [...new Set(Object.values(cfg.roles).map((r) => r.access))];
    const warnings = [];
    for (const t of cfg.tiers) {
      for (const access of accesses) {
        const message = runtimeFor(t.runtime).weakerConfinement(access, cfg.docs_paths);
        if (message) warnings.push({ tier: t.name, runtime: t.runtime, access, message });
      }
      for (const r of Object.values(cfg.roles)) {
        const message = runtimeFor(t.runtime).grantWarning(r.grants);
        if (message) warnings.push({ tier: t.name, runtime: t.runtime, access: r.access, role: r.name, message });
      }
    }
    const code = OK;
    const errors: string[] = [];
    json(io, { ok: code === OK, multiplexer: cfg.multiplexer, tiers, warnings, errors });
    for (const e of errors) io.stderr.write(`maestro: ${e}\n`);
    return code;
  } finally {
    ctx.store.close();
  }
}

async function runCommand(cmd: string, argv: string[], io: IO, commandTail?: string[]): Promise<number> {
  const buildCtx: typeof baseBuildCtx = (...args) => {
    const ctx = baseBuildCtx(...args);
    if (io.serveHost) Object.assign(ctx, { serveHost: io.serveHost });
    return ctx;
  };
  const { values: v, positionals: pos } = parseCommand(cmd, argv);

  if (cmd === "config") {
    if (pos.length !== 1 || pos[0] !== "check") throw new UsageError("usage: maestro config check");
    return configCheck(io);
  }

  if (cmd === "configure") {
    if (pos.length !== 1 || pos[0] !== "check" || (v.json && v.hook)) throw new UsageError("usage: maestro configure check [--json] [--hook]");
    if (v.hook) {
      try {
        const main = findMainCheckout(io.cwd);
        const inMain = inMainCheckout(io.cwd, main);
        // Refresh GitHub merge-queue detection on every session start, even from a worktree;
        // only the AGENTS.md instruction-block nag stays gated to the main checkout. Skip the
        // network when the cache is fresh enough (an explicit `configure check`/`configure_check`
        // never skips it).
        const report = configureCheck(io.cwd, io.env, undefined, { maxDetectionAgeMs: 15 * 60 * 1000 });
        const lines: string[] = [];
        if (inMain && !(report.block === "current" && !report.conflicts.length)) lines.push(hookLine(report));
        lines.push(...report.featureWarnings);
        if (lines.length) {
          const line = lines.join("\n");
          json(io, { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: line }, systemMessage: line });
        }
      } catch { /* Hooks must stay silent on configuration and filesystem errors. */ }
      return OK;
    }
    const report = configureCheck(io.cwd, io.env);
    if (v.json) json(io, report);
    else {
      io.stdout.write(`${report.file}: ${report.block}; ${report.missing.length} missing rules, ${report.removed.length} removed rules, ${report.conflicts.length} conflicts\n`);
      for (const warning of report.featureWarnings) io.stdout.write(`maestro: ${warning}\n`);
    }
    return OK;
  }

  if (cmd === "workspace") {
    const sub = pos[0];
    if (sub === "detect") {
      if (pos.length !== 1) throw new UsageError("usage: maestro workspace detect [--json]");
      const result = detect(io.cwd);
      if (v.json === true) { json(io, result); return OK; }
      io.stdout.write(renderWorkspaceDetect(io.cwd, result));
      return OK;
    }
    if (sub === "clone") {
      if (pos.length !== 2) throw new UsageError("usage: maestro workspace clone <url> [--name NAME]");
      const result = await clone(io.cwd, pos[1]!, v.name as string | undefined, io.env);
      if (v.json === true) json(io, result); else io.stdout.write(`${result.path}\n`);
      return OK;
    }
    if (sub === "validate-docs-home") {
      if (pos.length !== 2) throw new UsageError("usage: maestro workspace validate-docs-home <path> [--json]");
      const result = validateDocsHome(resolve(io.cwd, pos[1]!), io.cwd);
      if (v.json === true) json(io, result);
      else io.stdout.write(result.ok ? "ok\n" : `rejected: ${result.reason}\n`);
      return result.ok ? OK : ERROR;
    }
    if (sub === "commit") {
      if (pos.length !== 1 || typeof v.plan !== "string") throw new UsageError("usage: maestro workspace commit --plan FILE [--json]");
      let planRaw: unknown;
      try {
        planRaw = JSON.parse(readFileSync(resolve(io.cwd, v.plan), "utf8"));
      } catch (error) {
        io.stderr.write(`maestro: invalid --plan ${v.plan}: ${error instanceof Error ? error.message : String(error)}\n`);
        return ERROR;
      }
      const parsedPlan = WorkspacePlanSchema.safeParse(planRaw);
      if (!parsedPlan.success) {
        const detail = parsedPlan.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`).join("; ");
        io.stderr.write(`maestro: invalid --plan ${v.plan}: ${detail}\n`);
        return ERROR;
      }
      const result = commit(io.cwd, parsedPlan.data, io.env);
      if (v.json === true) json(io, result);
      else {
        io.stdout.write(`committed ${result.workspaceYmlPath} (${result.commitSha})\n`);
        io.stdout.write(`linked: ${result.linked.join(", ") || "(none)"}\n`);
        io.stdout.write(`excluded: ${result.excluded.map(e => `${e.path} (${e.reason})`).join(", ") || "(none)"}\n`);
        if (result.warnings.length > 0) io.stdout.write(`warnings: ${result.warnings.join("; ")}\n`);
      }
      return OK;
    }
    throw new UsageError("usage: maestro workspace detect [--json] | clone <url> [--name NAME] | validate-docs-home <path> [--json] | commit --plan FILE [--json]");
  }

  const cwd = typeof v.cwd === "string" ? resolve(io.cwd, v.cwd) : io.cwd;
  let ctx: Ctx | undefined;
  let runStore: Store | undefined;
  try {
    if (cmd === "lease") {
      if (pos.length !== 1 || pos[0] !== "exec" || !commandTail?.length) throw new UsageError("usage: maestro lease exec [--kind suite|file|compile|install] [--attach ID] [--tool-use-id ID] -- <command...>");
      const kind = v.kind;
      if (kind !== undefined && kind !== "suite" && kind !== "file" && kind !== "compile" && kind !== "install") throw new UsageError("bad --kind; use suite, file, compile or install");
      const attachToLeaseId = v.attach === undefined ? undefined : Number(v.attach);
      if (attachToLeaseId !== undefined && (!Number.isSafeInteger(attachToLeaseId) || attachToLeaseId < 1)) throw new UsageError("--attach must be a positive integer");
      ctx = buildCtx(io.cwd, io.env, "none");
      const leaseDeps: LeaseDeps = { env: io.env, homedir, now: ctx.now, procStart, bootId, readMounts, hostProbe: realHostProbe() };
      const dbPath = leaseDbPath(io.env, homedir);
      const sizeReader: HistoryReader = identity => {
        const samples = recentSamples(dbPath, leaseDeps, identity.checkout, profileKey(identity.command));
        if (samples.length >= PROFILE_MIN_SAMPLES) return samples.map(sample => ({ id: sample.id, wallMs: sample.wallMs, cpuRatio: sample.cpuRatio, peakRssBytes: sample.peakRssBytes }));
        return (["setup", "prepare", "test"] as const).flatMap(sampleKind => ctx!.store.commandSamples.recent(identity.checkout, sampleKind, identity.command));
      };
      const runId = io.env.MAESTRO_RUN_ID;
      const run = runId ? ctx.store.getRun(runId) : undefined;
      const attempt = run ? ctx.store.attempts(run.id).at(-1) : undefined;
      const associated = liveWorkerAttempt(run, attempt) && attempt.ended_at === undefined;
      const reader = process.platform === "darwin"
        ? createDarwinReader({ run: (args) => {
          try { return { stdout: execFileSync("ps", args, { encoding: "utf8" }), status: 0 }; }
          catch (error) {
            const failure = error as { stdout?: string; status?: number };
            return { stdout: failure.stdout ?? "", status: failure.status ?? 1 };
          }
        } })
        : createLinuxReader();
      const result = await runLeaseExec({
        command: commandTail.join(" "), ...(typeof v["tool-use-id"] === "string" ? { toolUseId: v["tool-use-id"] } : {}),
        ...(kind !== undefined ? { kind: kind as ExplicitKind } : {}), ...(attachToLeaseId !== undefined ? { attachToLeaseId } : {}),
        configured: configuredCommands(ctx.cfg), dbPath, leaseDeps, cap: ctx.cfg.leaseCapacity, sizeReader, reader,
        clock: { now: () => performance.now(), sleep: (ms) => new Promise<void>(resolve => setTimeout(resolve, ms)) },
        holder: { pid: process.pid, start: procStart(process.pid) ?? "", bootId: bootId() ?? "" },
        runId: associated ? run!.id : null, attemptN: associated ? attempt!.n : null,
        priority: associated ? execLeasePriority(ctx.store, io.env.MAESTRO_RUN_TOKEN, run) : 0,
        appendEvent: event => appendBypassEvent(ctx!.store, { at: ctx!.now(), runtime: "claude", outcome: event.outcome, checkout: cwd, command: event.command, runId: associated ? run!.id : null, ...(event.toolUseId ? { toolUseId: event.toolUseId } : {}) }),
        ...defaultLeaseExecRuntime,
        onSignal: handler => { process.on("SIGINT", handler); process.on("SIGTERM", handler); process.on("SIGHUP", handler); },
        cwd, env: io.env,
      });
      if (result.stderr) io.stderr.write(result.stderr + "\n");
      return result.exitCode;
    }
    if (cmd === "mcp") {
      if (pos.length || (v.worker === true && v.restart === true)) throw new UsageError("usage: maestro mcp [--worker | --restart]");
      if (v.restart === true) {
        const result = await ensureMcpDaemon({
          env: io.env, ...daemonHostDefaults(io.env), restart: true,
        });
        json(io, { url: result.url, pid: result.pid, replaced: result.replaced });
        return OK;
      }
      if (v.worker === true) {
        ctx = buildCtx(io.cwd, io.env, "none");
        const dbPath = leaseDbPath(io.env, homedir);
        const leaseDeps: LeaseDeps = { env: io.env, homedir, now: ctx.now, procStart, bootId, readMounts, hostProbe: realHostProbe() };
        const sizeReader: HistoryReader = identity => identity.kind === "explicit"
          ? (() => {
            const samples = recentSamples(dbPath, leaseDeps, identity.checkout, profileKey(identity.command));
            return samples.length >= PROFILE_MIN_SAMPLES
              ? samples.map(sample => ({ id: sample.id, wallMs: sample.wallMs, cpuRatio: sample.cpuRatio, peakRssBytes: sample.peakRssBytes }))
              : (["setup", "prepare", "test"] as const).flatMap(kind => ctx!.store.commandSamples.recent(identity.checkout, kind, identity.command));
          })()
          : ctx!.store.commandSamples.recent(identity.checkout, identity.kind, identity.command);
        const lease = { dbPath, leaseDeps, cap: ctx.cfg.leaseCapacity, maxWaitS: ctx.cfg.lease_max_wait_s, sizeReader } satisfies WorkerLeaseDeps;
        let workerLease: WorkerLeaseDeps | undefined;
        try {
          const runId = resolveToken(ctx.store, io.env.MAESTRO_RUN_TOKEN).runId;
          const attempt = ctx.store.attempts(runId).at(-1);
          if (liveWorkerAttempt(ctx.store.getRun(runId), attempt)) workerLease = lease;
        } catch { /* invalid tokens are handled by each worker tool */ }
        await runWorkerStdio({ store: ctx.store, token: io.env.MAESTRO_RUN_TOKEN, now: ctx.now, env: io.env, ctx, ...(workerLease ? { lease: workerLease } : {}) });
        return OK;
      }
      // One Ctx (and store) for the whole server lifetime: a fresh one per tool call would leak a DB handle every call.
      let configError: ConfigError | undefined;
      try { ctx = buildCtx(io.cwd, io.env); }
      catch (error) { if (!(error instanceof ConfigError)) throw error; configError = error; }
      const liveCtx = ctx;
      const { dbPath, leaseDeps } = productionLeaseDeps(io.env, () => liveCtx?.now() ?? Date.now());
      const sizeReader = controllerSizeReader(dbPath, leaseDeps, () => {
        if (configError) throw configError;
        if (!liveCtx) throw new Error("MCP configuration is unavailable");
        return liveCtx.store;
      });
      const sessionId = claudeSessionIdFor(claudeConfigDir(io.env), process.ppid, io.env);
      const lease = { dbPath, leaseDeps, cap: liveCtx?.cfg.leaseCapacity, maxWaitS: liveCtx?.cfg.lease_max_wait_s, sizeReader, parentPid: process.ppid, ...(sessionId ? { sessionId } : {}) } satisfies ControllerLeaseDeps;
      await runStdio(() => { if (configError) throw configError; return ctx!; }, io.cwd, io.env, {
        opener: systemOpener(io.env, process.platform),
        hasDisplay: hasDisplay(io.env, process.platform),
      }, staleBuildCheck({}), lease);
      return OK;
    }
    switch (cmd) {
      case "session": {
        const sub = pos[0];
        if (pos.length !== 1 || (sub !== "kickoff" && sub !== "wrapup" && sub !== "restart")) throw new UsageError("usage: maestro session kickoff|restart|wrapup");
        const phase = v.phase;
        const branches = (v.branch as string[] | undefined) ?? [];
        if (new Set(branches).size !== branches.length) throw new UsageError("duplicate --branch");
        if (sub === "restart" && (phase !== undefined || v.session !== undefined || v.prepare !== undefined || v.outcome !== undefined || v["outcomes-file"] !== undefined)) throw new UsageError("session restart accepts only --branch, --cursor and --json");
        if (sub === "kickoff" && (phase !== undefined || v.session !== undefined || v.prepare !== undefined || v.outcome !== undefined || v["outcomes-file"] !== undefined)) throw new UsageError("session kickoff accepts only --cursor and --json");
        if (sub === "wrapup" && phase !== "prepare" && phase !== "finalize" && phase !== "summary") throw new UsageError("session wrapup needs --phase prepare|finalize|summary");
        const sessionId = v.session === undefined ? undefined : parseNumber("session", v.session);
        const prepareSeq = v.prepare === undefined ? undefined : parseNumber("prepare", v.prepare);
        if (sessionId !== undefined && (!Number.isSafeInteger(sessionId) || sessionId < 1)) throw new UsageError("--session must be a positive integer");
        if (prepareSeq !== undefined && (!Number.isSafeInteger(prepareSeq) || prepareSeq < 1)) throw new UsageError("--prepare must be a positive integer");
        if (sub === "wrapup" && phase === "prepare" && (sessionId !== undefined || prepareSeq !== undefined || v.cursor !== undefined || v.outcome !== undefined || v["outcomes-file"] !== undefined)) throw new UsageError("session wrapup prepare accepts only --phase and --json");
        if (sub === "wrapup" && phase === "summary" && (sessionId === undefined || prepareSeq !== undefined || v.outcome !== undefined || v["outcomes-file"] !== undefined)) throw new UsageError("session wrapup summary needs --session ID");
        if (sub === "wrapup" && phase === "finalize" && (sessionId === undefined || prepareSeq === undefined)) throw new UsageError("session wrapup finalize needs --session ID --prepare SEQ");
        let outcomes: Record<string, OutcomeInput> = {};
        if (phase === "finalize") {
          const file = v["outcomes-file"];
          if (typeof file === "string") {
            try {
              const parsed: unknown = JSON.parse(readFileSync(resolve(cwd, file), "utf8"));
              if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("expected a JSON object");
              outcomes = parsed as typeof outcomes;
            } catch (error) { throw new UsageError(`bad --outcomes-file ${file}: ${error instanceof Error ? error.message : String(error)}`); }
          }
          for (const entry of (v.outcome as string[] | undefined) ?? []) {
            const split = entry.indexOf("=");
            if (split < 1) throw new UsageError(`bad --outcome ${entry}; use worktree=outcome`);
            const path = entry.slice(0, split);
            if (Object.hasOwn(outcomes, path)) throw new UsageError(`duplicate --outcome for ${path}`);
            outcomes[path] = entry.slice(split + 1) as typeof outcomes[string];
          }
          for (const [path, value] of Object.entries(outcomes)) {
            const separator = typeof value === "string" ? value.indexOf(":") : -1;
            const outcome = typeof value === "string" ? (separator < 0 ? value : value.slice(0, separator)) : value?.outcome;
            if (!path || (outcome !== "safe" && outcome !== "idle" && outcome !== "timeout" && outcome !== "unreachable")) throw new UsageError(`bad outcome for ${path}`);
            const rawStatus = typeof value === "string" ? (separator < 0 ? undefined : value.slice(separator + 1)) : value?.status;
            if (rawStatus !== undefined) {
              if (typeof rawStatus !== "string") throw new UsageError(`bad outcome status for ${path}`);
              const status = rawStatus.trim();
              if (!status || /[\r\n]/.test(status)) throw new UsageError(`bad outcome status for ${path}`);
              outcomes[path] = { outcome, status };
            } else outcomes[path] = outcome;
          }
        }
        ctx = buildCtx(cwd, io.env, io.mux, io.ports);
        const deps = buildDeps(ctx);
        const cursor = typeof v.cursor === "string" ? v.cursor : undefined;
        const result = sub === "kickoff" ? await kickoff(deps, ctx, { cursor })
          : sub === "restart" ? await restart(deps, ctx, { ...(branches.length ? { branches } : {}), cursor })
          : phase === "prepare" ? await wrapupPrepare(deps, ctx)
          : phase === "finalize" ? await wrapupFinalize(deps, ctx, { sessionId: sessionId!, prepareSeq: prepareSeq!, outcomes, cursor })
          : await wrapupSummary(deps, ctx, { sessionId: sessionId!, cursor });
        if (v.json === true) json(io, result);
        else {
          const label = `session ${sub}${sub === "wrapup" ? ` ${phase}` : ""}`;
          if ("busy" in result) io.stdout.write(`${label}: busy\n`);
          else if ("restarted" in result) {
            for (const item of result.restarted) io.stdout.write(`restarted ${item.branch} (${item.path}): resumed session ${item.sessionId}\n`);
            for (const item of result.skipped) io.stdout.write(`skipped ${item.branch}${item.path ? ` (${item.path})` : ""}: ${item.reason}\n`);
            for (const item of result.failed) io.stdout.write(`failed ${item.branch}${item.path ? ` (${item.path})` : ""}: ${item.reason}\n`);
            if (result.next) io.stdout.write(`next cursor: ${result.next}\n`);
            io.stdout.write(`${label}: restarted=${result.restarted.length} skipped=${result.skipped.length} failed=${result.failed.length} done=${result.done}\n`);
          }
          else if ("done" in result) io.stdout.write(`${label}: done=${result.done}${result.next ? ` next=${result.next}` : ""}\n`);
          else io.stdout.write(`${label}: session=${result.sessionId} prepare=${result.prepareSeq} worktrees=${result.worktrees.length}\n`);
        }
        return OK;
      }
      case "feature": {
        const sub = pos[0];
        if (sub !== "gate" && sub !== "gate-ask" && sub !== "gate-verdict") {
          for (const flag of ["author-run", "verdict", "reason", ...(sub === "approve" ? [] : ["json"])]) {
            if (v[flag] !== undefined) throw new UsageError(`--${flag} is not valid for feature ${sub ?? "command"}`);
          }
        }
        const roles = Object.keys(loadConfig(cwd, io.env).roles);
        let out: unknown;
        if (sub === "start" && pos.length === 2) {
          ctx = buildCtx(cwd, io.env, io.mux, io.ports);
          out = await startFeature(ctx, { cwd, ref: pos[1]!, ...(typeof v["report-to"] === "string" ? { reportTo: v["report-to"] } : {}) });
        }
        else if (sub === "ux-start" && pos.length <= 2) {
          const result = await featureUxStart(cwd, io.env, pos[1], new Date().toISOString().slice(0, 10));
          if ('result' in result) {
            io.stderr.write(`${result.stderr}\n`);
            json(io, result.result);
            return ERROR;
          }
          out = result;
        }
        else if (sub === "resolve" && pos.length === 2) out = await featureResolve(cwd, io.env, pos[1]!);
        else if (sub === "stage" && pos.length <= 2) out = await featureStage(cwd, io.env, pos[1], new Date().toISOString().slice(0, 10));
        else if (sub === "check" && pos.length === 2) {
          out = await featureCheck(cwd, io.env, pos[1]!, roles);
          json(io, out);
          return (out as { findings: unknown[] }).findings.length ? ERROR : OK;
        } else if (sub === "new" && (pos.length === 2 || pos.length === 3)) out = await featureNew(cwd, io.env, pos[1]!, pos[2], new Date().toISOString().slice(0, 10));
        else if (sub === "gate" && pos.length === 2) {
          for (const flag of Object.keys(v)) if (flag !== "author-run" && flag !== "json") throw new UsageError(`--${flag} is not valid for feature gate`);
          ctx = buildCtx(cwd, io.env, io.mux, io.ports);
          const result = await featureGate(ctx, cwd, pos[1]!, v["author-run"] as string | undefined);
          if (v.json) json(io, result); else io.stdout.write(renderGate(result));
          return OK;
        } else if (sub === "gate-ask" && pos.length === 2) {
          for (const flag of Object.keys(v)) if (flag !== "json") throw new UsageError(`--${flag} is not valid for feature gate-ask`);
          ctx = buildCtx(cwd, io.env, io.mux, io.ports);
          const result = await featureGateAsk(ctx, cwd, pos[1]!);
          if (v.json) json(io, result); else io.stdout.write(renderGateAsk(result));
          return OK;
        } else if (sub === "gate-verdict" && pos.length === 2) {
          for (const flag of Object.keys(v)) if (flag !== "verdict" && flag !== "reason" && flag !== "json") throw new UsageError(`--${flag} is not valid for feature gate-verdict`);
          if (v.verdict !== "approve" && v.verdict !== "changes-requested") throw new UsageError("--verdict must be approve or changes-requested");
          if (typeof v.reason !== "string") throw new UsageError("--reason TEXT is required");
          ctx = buildCtx(cwd, io.env, io.mux, io.ports);
          const result = await featureGateVerdict(ctx, cwd, pos[1]!, v.verdict, v.reason);
          if (v.json) json(io, result);
          else if (result.source === "pre-opt-in ask")
            io.stdout.write(`ACTION: human_verdict\nVERDICT: ${result.verdict}\nREVISION: sha256:${result.revision_hash}\n${result.verdict === "changes-requested" ? "PATH: pre-opt-in ask\n" : ""}`);
          else io.stdout.write(`VERDICT: ${result.verdict}\nREVISION: sha256:${result.revision_hash}\n${result.verdict === "changes-requested" ? "PATH: human_path\n" : ""}`);
          return OK;
        }
        else if (sub === "approve" && pos.length === 2) {
          const type = docType(pos[1]!);
          const stage = type === "architecture" ? "hld" : type;
          const listed = loadConfig(cwd, io.env).workflow.auto_approve.includes(stage as "hld" | "qa-plan" | "plan");
          out = await featureApprove(cwd, io.env, pos[1]!, roles, undefined, Date.now);
          const approval = out as Awaited<ReturnType<typeof featureApprove>>;
          if ('error' in approval) {
            if (approval.error === 'ux_mockups_unavailable')
              io.stderr.write(`maestro: feature UX approval blocked: ${approval.reason}\n`);
            json(io, approval);
            return ERROR;
          }
          if (listed && !v.json) {
            const hash = revisionHash(readFileSync(resolve(cwd, pos[1]!), "utf8"), pos[1]!);
            io.stdout.write(`CHECK: passed\nGATE: approved for sha256:${hash}\nSTATUS: Approved\nCOMMIT: ${approval.commit}\n`);
            return OK;
          }
        }
        else if (sub === "signoff" && pos.length <= 2) {
          if (v.by !== undefined && v.by !== "qa" && v.by !== "user") throw new UsageError("--by must be qa or user");
          out = await featureSignoff(cwd, io.env, pos[1], (v.set as string[] | undefined) ?? [], (v.by as "qa" | "user" | undefined) ?? "qa", v.note as string | undefined, v.readiness as "Verified" | "Unverified" | undefined);
        } else if (sub === "signoff-sheet" && pos.length <= 2) {
          io.stdout.write(await featureSignoffSheet(cwd, io.env, pos[1]) + "\n");
          return OK;
        } else if (sub === "signoff-open" && pos.length <= 2) {
          ctx = buildCtx(cwd, io.env, undefined, io.ports);
          out = await featureSignoffOpen(ctx, { cwd, ref: pos[1] });
        } else if (sub === "finish" && pos.length <= 2) {
          ctx = buildCtx(cwd, io.env, io.mux, io.ports);
          out = await finishFeature(ctx, { cwd, ref: pos[1] });
        } else throw new UsageError("usage: maestro feature start REF [--report-to NAME] | ux-start [REF] | resolve REF | stage [REF] | check DOC|REF | new TYPE [REF] | gate DOC [--author-run RUN_ID] [--json] | gate-ask DOC [--json] | gate-verdict DOC --verdict approve|changes-requested --reason TEXT [--json] | approve DOC | signoff [REF] | finish [REF]");

        json(io, out);
        return OK;
      }
      case "serve": {
        if (v["restart-host"] === true) {
          if (v.stop === true || v.proxy === true || v.foreground === true || v.slug !== undefined || pos.length)
            throw new UsageError("usage: maestro serve --restart-host [--json]");
          if (io.serveHost) {
            const count = (await io.serveHost.registrations()).length;
            if (v.json === true) json(io, { restarted: true, registrations: count, failed: {} });
            else io.stdout.write(`serve host restarted; ${count} registrations, 0 failed\n`);
            return OK;
          }
          const options = { ...serveHostDefaults(io.env), restart: true };
          const host = await ensureServeHost(options);
          const token = readFileSync(join(options.stateDir, "serve-host.token"), "utf8").trim();
          const response = await fetch(`http://127.0.0.1:${host.port}/__maestro/registrations`, {
            headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(1500),
          });
          if (!response.ok) throw new Error(`serve host replay report failed: ${response.status}`);
          const report = await response.json() as { registrations: unknown[]; errors: Record<string, string> };
          const result = { restarted: true, pid: host.pid, registrations: report.registrations.length, failed: report.errors };
          if (v.json === true) json(io, result);
          else io.stdout.write(`serve host restarted (pid ${host.pid}); ${result.registrations} registrations, ${Object.keys(result.failed).length} failed\n` +
            Object.entries(result.failed).map(([root, error]) => `${root}: ${error}\n`).join(""));
          return OK;
        }
        if (v.foreground === true) {
          if (v.stop === true || v.proxy === true || v.slug !== undefined || v.json === true || pos.length > 1) {
            throw new UsageError("usage: maestro serve --foreground [<root>]");
          }
          ctx = buildCtx(cwd, io.env, undefined, io.ports);
          await serveForeground(ctx, { cwd, out: io.stdout, ...(pos[0] ? { root: pos[0] } : {}) });
          return OK;
        }
        if (v.proxy === true) {
          if (v.stop === true || pos.length > 1) throw new UsageError("usage: maestro serve --proxy [<service|url>] --slug <slug>");
          if (typeof v.slug !== "string") throw new UsageError("--slug is required with --proxy");
          try { validSlug(v.slug); } catch (error) { throw new UsageError(error instanceof Error ? error.message : String(error)); }
          ctx = buildCtx(cwd, io.env, undefined, io.ports);
          const result = await serveProxy(ctx, { cwd, ...(pos[0] ? { target: pos[0] } : {}), slug: v.slug });
          if (v.json === true) json(io, result); else io.stdout.write(result.url + "\n");
          return OK;
        }
        if (pos.length || v.slug !== undefined) throw new UsageError("usage: maestro serve [--stop | --restart-host] [--json]");
        ctx = buildCtx(cwd, io.env, undefined, io.ports);
        if (v.stop === true) {
          const result = await stopServe(ctx, { cwd });
          json(io, v.json === true ? result : { stopped: result.stopped });
        } else json(io, await serve(ctx, { cwd }));
        return OK;
      }
      case "open": {
        if (pos.length > 1) throw new UsageError("usage: maestro open <path|url> | --ref REF --kind KIND | --app-service NAME | --app-port N");
        const service = v["app-service"] as string | undefined;
        const portRaw = v["app-port"] as string | undefined;
        const appPort = portRaw === undefined ? undefined : Number(portRaw);
        if (portRaw !== undefined && (!/^\d+$/.test(portRaw) || !Number.isInteger(appPort) || appPort! < 1 || appPort! > 65535)) throw new UsageError(`bad --app-port ${portRaw}; use a port from 1 to 65535`);
        const selectors = [pos[0], v.kind, service, portRaw].filter(value => value !== undefined).length;
        const appSelector = service !== undefined || portRaw !== undefined;
        if (selectors !== 1 || (v.ref !== undefined && v.kind === undefined) || (service !== undefined && portRaw !== undefined)
          || ((v.file !== undefined || v.version !== undefined) && v.kind === undefined)
          || ((v.kind === "ux" || v.kind === "mockup") && v.ref === undefined)
          || ((v["app-path"] !== undefined || v["app-slug"] !== undefined) && !appSelector)) {
          throw new UsageError("give exactly one of path or URL, --kind (with optional --ref), --app-service or --app-port");
        }
        let target: OpenTarget;
        if (pos[0] !== undefined) {
          try { new URL(pos[0]); target = { url: pos[0] }; }
          catch { target = { path: pos[0] }; }
        } else if (v.kind !== undefined) {
          const kinds = ["prd", "architecture", "ux", "qa-plan", "plan", "signoff", "mockup"];
          if (!kinds.includes(String(v.kind))) throw new UsageError(`bad --kind ${String(v.kind)}; use ${kinds.join(", ")}`);
          target = { kind: v.kind as "prd" | "architecture" | "ux" | "qa-plan" | "plan" | "signoff" | "mockup", ...(typeof v.ref === "string" ? { ref: v.ref } : {}), ...(typeof v.file === "string" ? { file: v.file } : {}), ...(typeof v.version === "string" ? { version: v.version as "current" | `v${number}` | "reference" } : {}) };
        } else {
          target = { app: { ...(service !== undefined ? { service } : {}), ...(appPort !== undefined ? { port: appPort } : {}), ...(typeof v["app-path"] === "string" ? { path: v["app-path"] } : {}), ...(typeof v["app-slug"] === "string" ? { slug: v["app-slug"] } : {}) } };
        }
        ctx = buildCtx(cwd, io.env, undefined, io.ports);
        const result = await openPage({ ctx, cwd, opener: io.opener ?? systemOpener(ctx.env, process.platform), hasDisplay: io.hasDisplay ?? hasDisplay(ctx.env, process.platform) }, target);
        json(io, result);
        return OK;
      }
      case "_serve": {
        if (pos.length !== 2 || !Number.isInteger(Number(pos[1])) || Number(pos[1]) < 1 || Number(pos[1]) > 65535) {
          throw new UsageError("usage: maestro _serve <root> <port>");
        }
        const root = resolve(pos[0]!);
        const signoff = loadConfig(root, io.env).workflow.signoff_url;
        await runServe(root, Number(pos[1]), { env: io.env, ...(signoff ? { signoffUrl: expandEnvFile(signoff, root) } : {}) });
        return OK;
      }
      case "_serve-host": {
        if (pos.length !== 2 || !/^\d+$/.test(pos[1]!) || Number(pos[1]) < 1 || Number(pos[1]) > 65535)
          throw new UsageError("usage: maestro _serve-host <state-dir> <port>");
        const stateDir = resolve(pos[0]!), port = Number(pos[1]);
        const host = await createServeHost({ stateDir, port, env: io.env, build: readBuildStamp(),
          clock: { now: Date.now, sleep: (ms) => new Promise((done) => setTimeout(done, ms)) },
        });
        const shutdown = () => { void closeServeHostWithin(host, SERVE_HOST_SHUTDOWN_MS, (code) => process.exit(code)); };
        process.once('SIGTERM', shutdown); process.once('SIGINT', shutdown);
        return await new Promise<number>(() => {});
      }
      case "_mcp-daemon": {
        if (pos.length !== 2 || !/^\d+$/.test(pos[1]!) || Number(pos[1]) < 1 || Number(pos[1]) > 65535) {
          throw new UsageError("usage: maestro _mcp-daemon <state-dir> <port>");
        }
        const stateDir = resolve(pos[0]!);
        const daemon = createDaemon({ env: io.env, stateDir, build: readBuildStamp() ?? "development" });
        await daemon.listen(Number(pos[1]));
        const drainAndClose = () => { void daemon.drain().then(() => daemon.close()).finally(() => process.exit(0)); };
        process.once("SIGTERM", drainAndClose);
        process.once("SIGINT", drainAndClose);
        return await new Promise<number>(() => {});
      }
      case "_proxy": {
        if (pos.length !== 4 || !/^\d+$/.test(pos[1]!) || Number(pos[1]) < 1 || Number(pos[1]) > 65535) throw new UsageError("usage: maestro _proxy <root> <port> <target> <slug>");
        const root = realpathSync(pos[0]!);
        const target = new URL(pos[2]!);
        validSlug(pos[3]!);
        const cfg = loadConfig(root, io.env);
        const store = openStore(resolve(cfg.dir, "maestro.db"));
        try { await runProxy(root, Number(pos[1]), { target, slug: pos[3]!, store, checkout: root, now: Date.now }); }
        finally { store.close(); }
        return OK;
      }
      case "task": {
        const [group, action, ...args] = pos;
        const treeAction = group === "tree" && ["new", "list", "show", "close"].includes(action ?? "");
        const operation = treeAction ? `tree ${action}` : group ?? "";
        const expected = operation === "tree new" || operation === "tree show" || operation === "tree close" || operation === "update" ? 1
          : operation === "add" ? 2 : operation === "tree list" ? 0 : -1;
        const actual = treeAction ? args : pos.slice(1);
        if (expected < 0 || actual.length !== expected) throw new UsageError("usage: maestro task tree new|list|show|close or task add|update ...");
        const allowed: Record<string, string[]> = {
          "tree new": ["issue", "file", "json"], "tree list": ["all", "json"],
          "tree show": ["json"], "tree close": ["json"],
          add: ["parent", "body", "dep", "json"],
          update: ["state", "assignee", "unassign", "parent", "top", "dep", "note", "title", "body", "json"],
        };
        for (const flag of Object.keys(v)) {
          if (!allowed[operation]!.includes(flag)) throw new UsageError(`--${flag} is not valid for maestro task ${operation}`);
        }
        if (v.assignee !== undefined && v.unassign === true) throw new UsageError("use --assignee or --unassign, not both");
        if (v.parent !== undefined && v.top === true) throw new UsageError("use --parent or --top, not both");
        const states = ["open", "in_progress", "done", "failed", "cancelled"] as const;
        if (v.state !== undefined && !states.includes(v.state as typeof states[number])) throw new UsageError(`bad --state ${String(v.state)}`);
        let items: Item[] | undefined;
        if (operation === "tree new" && v.file !== undefined) {
          let raw: unknown;
          try {
            raw = JSON.parse(readFileSync(resolve(io.cwd, v.file as string), "utf8"));
          } catch (e) { throw new UsageError(`cannot read plan ${String(v.file)}: ${e instanceof Error ? e.message : String(e)}`); }
          const parsed = taskItemsSchema.safeParse(raw);
          if (!parsed.success) {
            const summary = parsed.error.issues.map(issue => `${issue.path.join(".") || "(root)"}: ${issue.message}`).join("; ");
            throw new TaskError(`tasks: invalid plan file: ${summary}`);
          }
          items = parsed.data;
        }
        ctx = buildCtx(cwd, io.env);
        const store = ctx.store;
        const now = ctx.now();
        const controller = { kind: "controller" as const, checkout: controllerCheckout(io.cwd) };
        let out: unknown;
        switch (operation) {
          case "tree new": out = createTree(store, { title: actual[0]!, worktree: cwd,
            ...(v.issue !== undefined ? { issue_ref: v.issue as string } : {}), ...(items !== undefined ? { tasks: items } : {}) }, now, runsDir(ctx.cfg)); break;
          case "tree list": out = { items: listTrees(store, v.all === true) }; break;
          case "tree show": {
            const view = readTree(store, controller, actual[0]!);
            if (v.json === true) json(io, view);
            else io.stdout.write(renderChecklist(store.tasks.getTree(actual[0]!)!, view.tasks, id => store.getRun(id)?.role) + "\n");
            return OK;
          }
          case "tree close": closeTree(store, actual[0]!, now); out = { id: actual[0] }; break;
          case "add": out = addTask(store, controller, { tree_id: actual[0]!, title: actual[1]!,
            ...(v.parent !== undefined ? { parent_id: v.parent as string } : {}),
            ...(v.body !== undefined ? { body: v.body as string } : {}),
            ...(v.dep !== undefined ? { depends_on: v.dep as string[] } : {}) }, now, runsDir(ctx.cfg)); break;
          case "update": {
            const patch: TaskPatch = {
              ...(v.state !== undefined ? { state: v.state as TaskPatch["state"] } : {}),
              ...(v.assignee !== undefined || v.unassign === true ? { assignee: v.unassign === true ? null : v.assignee as string } : {}),
              ...(v.parent !== undefined || v.top === true ? { parent_id: v.top === true ? null : v.parent as string } : {}),
              ...(v.dep !== undefined ? { depends_on: v.dep as string[] } : {}),
              ...(v.note !== undefined ? { note: v.note as string } : {}),
              ...(v.title !== undefined ? { title: v.title as string } : {}),
              ...(v.body !== undefined ? { body: v.body as string } : {}),
            };
            updateTask(store, controller, actual[0]!, patch, now, runsDir(ctx.cfg));
            out = presentUpdatedTask(store, actual[0]!);
            break;
          }
        }
        json(io, out);
        return OK;
      }
      case "bug-report": {
        const { collectDiagnostics, projectRootFor } = await import("../bugreport/diagnostics.ts");
        const { fileReport, searchDuplicates } = await import("../bugreport/file.ts");
        const [sub, ...args] = pos;
        if ((sub !== "context" && sub !== "search" && sub !== "file") || args.length !== (sub === "search" ? 1 : 0)) throw new UsageError("usage: maestro bug-report context|search|file ...");
        const allowed = sub === "context" ? ["run"] : sub === "search" ? [] : ["run", "input", "title", "summary", "happened", "repro", "expected", "actual", "severity", "severity-reason", "comment-on", "dry-run", "confirm-digest"];
        for (const flag of Object.keys(v)) if (!allowed.includes(flag)) throw new UsageError(`--${flag} is not valid for maestro bug-report ${sub}`);
        const runs = v.run as string[] | undefined;
        let cfg: ReturnType<typeof loadConfig> | undefined;
        try { cfg = loadConfig(io.cwd, io.env); }
        catch (error) { if (!(error instanceof ConfigError)) throw error; }
        const projectRoot = cfg ? dirname(cfg.dir) : projectRootFor(io.cwd);
        if (sub === "context") {
          json(io, collectDiagnostics({ env: io.env, cwd: io.cwd, projectRoot, cfg, runs }));
          return OK;
        }
        if (sub === "search") {
          json(io, await searchDuplicates(args[0]!, { env: io.env, projectRoot }));
          return OK;
        }
        const keys = ["title", "summary", "happened", "repro", "expected", "actual", "severity", "severity-reason"] as const;
        let raw: Record<string, unknown>;
        if (v.input !== undefined) {
          if (keys.some(key => v[key] !== undefined)) throw new UsageError("use --input or field flags, not both");
          const path = v.input as string;
          try { raw = JSON.parse(path === "-" ? await readAll(io.stdin ?? process.stdin) : readFileSync(resolve(io.cwd, path), "utf8")); }
          catch (error) { throw new UsageError(`cannot read bug-report input: ${error instanceof Error ? error.message : String(error)}`); }
          if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new UsageError("bug-report input must be a JSON object");
          if (Object.keys(raw).some(key => ![...keys, "severity_reason", "runs", "comment_on", "dry_run", "confirm_digest"].includes(key))) throw new UsageError("unknown bug-report input field");
        } else raw = v;
        const field = (name: string) => raw[name] ?? (name === "severity_reason" ? raw["severity-reason"] : undefined);
        for (const key of ["title", "summary", "happened", "repro", "expected", "actual", "severity_reason"]) {
          if (typeof field(key) !== "string") throw new UsageError(`bug-report file needs ${key}`);
        }
        const severityValue = field("severity");
        if ((typeof severityValue !== "string" && typeof severityValue !== "number") || !/^[0-3]$/.test(String(severityValue))) throw new UsageError("bad --severity; use 0, 1, 2, 3");
        const input: BugReportInput = { title: field("title") as string, summary: field("summary") as string, happened: field("happened") as string,
          repro: field("repro") as string, expected: field("expected") as string, actual: field("actual") as string,
          severity: Number(severityValue) as Severity, severityReason: field("severity_reason") as string };
        const inputRuns = raw.runs;
        if (inputRuns !== undefined && (!Array.isArray(inputRuns) || !inputRuns.every(x => typeof x === "string"))) throw new UsageError("runs must be an array of run ids");
        input.runs = runs ?? inputRuns as string[] | undefined;
        const commentOn = v["comment-on"] ?? raw.comment_on;
        if (commentOn !== undefined && typeof commentOn !== "string") throw new UsageError("comment_on must be a string");
        const dryRun = v["dry-run"] ?? raw.dry_run;
        if (dryRun !== undefined && typeof dryRun !== "boolean") throw new UsageError("dry_run must be a boolean");
        const confirmDigest = v["confirm-digest"] ?? raw.confirm_digest;
        if (confirmDigest !== undefined && typeof confirmDigest !== "string") throw new UsageError("confirm_digest must be a string");
        const diagnostics = collectDiagnostics({ env: io.env, cwd: io.cwd, projectRoot, cfg, runs: input.runs });
        json(io, await fileReport({ input, diagnostics, commentOn: commentOn as string | undefined, dryRun: dryRun as boolean | undefined, confirmDigest: confirmDigest as string | undefined }, { env: io.env, projectRoot }));
        return OK;
      }
      case "issue": {
        const [sub, ...args] = pos;
        const arity = { detect: 0, setup: 0, create: 0, get: 1, relations: 1, link: 1, unlink: 1, relink: 1, comment: 1, search: 1, update: 1 } as const;
        if (sub === undefined || !(sub in arity) || args.length !== arity[sub as keyof typeof arity]) {
          throw new UsageError("usage: maestro issue detect|setup|create|get|relations|link|unlink|relink|comment|search|update ...");
        }
        const allowed: Record<keyof typeof arity, readonly string[]> = {
          detect: [], setup: [], get: [], relations: [], relink: ["worktree"],
          link: ["parent", "blocked-by", "blocks"], unlink: ["parent", "blocked-by", "blocks"],
          comment: ["body", "body-text"],
          create: ["kind", "title", "body", "body-text", "severity", "priority", "label", "parent", "blocked-by"],
          search: ["kind", "state", "limit"],
          update: ["title", "body", "body-text", "state", "kind", "severity", "priority", "add-label", "remove-label", "assignee", "no-assignees"],
        };
        for (const flag of Object.keys(v)) {
          if (!allowed[sub as keyof typeof allowed].includes(flag)) throw new UsageError(`--${flag} is not valid for maestro issue ${sub}`);
        }
        if (sub === "relink") {
          ctx = buildCtx(cwd, io.env);
          json(io, await relinkWorktree(ctx, { cwd: typeof v.worktree === "string" ? resolve(cwd, v.worktree) : cwd, issue: args[0]! }));
          return OK;
        }
        if (sub === "link" || sub === "unlink") {
          const blockedBy = v["blocked-by"] as string[] | undefined;
          if (Number(v.parent !== undefined) + Number(blockedBy !== undefined) + Number(v.blocks !== undefined) !== 1 || (blockedBy !== undefined && blockedBy.length !== 1)) {
            throw new UsageError("give exactly one of --parent, --blocked-by, --blocks");
          }
        }
        if (sub === "create" && typeof v.title !== "string") throw new UsageError("issue create needs --title T");
        if (sub === "update" && v.assignee !== undefined && v["no-assignees"] === true) throw new UsageError("use --assignee or --no-assignees, not both");
        const kind = v.kind === undefined && sub !== "create" ? undefined : issueKind(v.kind);
        const severity = issueSeverity(v.severity, sub === "update");
        const priority = issuePriority(v.priority, sub === "update");
        const state = issueState(v.state, sub === "search");
        const limit = v.limit === undefined ? undefined : Number(v.limit);
        if (v.limit !== undefined && (typeof v.limit !== "string" || !/^\d+$/.test(v.limit) || !Number.isSafeInteger(limit) || limit! < 1)) {
          throw new UsageError(`bad --limit ${String(v.limit)}; use a positive integer`);
        }
        const body = sub === "create" || sub === "comment" || v.body !== undefined || v["body-text"] !== undefined ? await textOf(io, io.cwd, v, "body") : undefined;
        ctx = buildCtx(cwd, io.env);
        const tracker = requireTracker(ctx.cfg, { env: ctx.env });
        let result: unknown;
        switch (sub) {
          case "detect": result = await tracker.detect(); break;
          case "setup": result = await tracker.setup(); break;
          case "create": {
            const draft: TicketDraft = { kind: kind!, title: v.title as string, body: body!, ...(severity !== undefined ? { severity: severity as Severity } : {}), ...(priority !== undefined ? { priority: priority as Priority } : {}), ...(v.label !== undefined ? { labels: v.label as string[] } : {}), ...(typeof v.parent === "string" ? { parent: v.parent } : {}), ...(v["blocked-by"] !== undefined ? { blockedBy: v["blocked-by"] as string[] } : {}) };
            requireDraftSupport(tracker, draft);
            result = await tracker.create(draft);
            break;
          }
          case "get": result = await tracker.get(args[0]!); break;
          case "comment": await tracker.comment(args[0]!, body!); result = { ok: true }; break;
          case "relations": result = await requireMethod(tracker, "relations")(args[0]!); break;
          case "link":
          case "unlink": {
            const link = { ...(typeof v.parent === "string" ? { parent: v.parent } : {}), ...(v["blocked-by"] !== undefined ? { blockedBy: (v["blocked-by"] as string[])[0]! } : {}), ...(typeof v.blocks === "string" ? { blocks: v.blocks } : {}) } as Link;
            await requireMethod(tracker, sub)(args[0]!, link);
            result = { ok: true };
            break;
          }
          case "search": result = await tracker.search({ text: args[0]!, ...(kind !== undefined ? { kind } : {}), ...(state !== undefined ? { state } : {}), ...(limit !== undefined ? { limit } : {}) }); break;
          case "update": result = await tracker.update(args[0]!, { ...(typeof v.title === "string" ? { title: v.title } : {}), ...(body !== undefined ? { body } : {}), ...(state !== undefined ? { state: state as "open" | "closed" } : {}), ...(kind !== undefined ? { kind } : {}), ...(severity !== undefined ? { severity } : {}), ...(priority !== undefined ? { priority } : {}), ...(v["add-label"] !== undefined ? { addLabels: v["add-label"] as string[] } : {}), ...(v["remove-label"] !== undefined ? { removeLabels: v["remove-label"] as string[] } : {}), ...(v.assignee !== undefined ? { assignees: v.assignee as string[] } : v["no-assignees"] === true ? { assignees: [] } : {}) }); break;
        }
        json(io, result);
        return OK;
      }
      case "pr": {
        if (pos.length < 1 || (pos[0] !== "create" && pos[0] !== "watch" && pos[0] !== "rerun" && pos[0] !== "merge") ||
          (pos[0] === "rerun" ? pos.length !== 2 : pos.length !== 1)) {
          throw new UsageError("usage: maestro pr create --title T (--body B | --body-file F) [--base B] [--draft] [--replace] [--no-closes]\n       maestro pr watch [--interval S] [--appear S] [--timeout MIN]\n       maestro pr rerun <check>\n       maestro pr merge [--dry-run] [--user-requested] [--json]");
        }
        if (pos[0] === "merge") {
          ctx = buildCtx(cwd, io.env);
          const merged = await prMerge(ctx, { cwd, dryRun: v["dry-run"] === true, userRequested: v["user-requested"] === true });
          if (v.json === true) json(io, merged);
          else io.stdout.write(`${merged.gates.map(g => `${g.ok ? "ok" : "FAIL"} ${g.name}: ${g.detail}`).join("\n")}\n${merged.merged ? `merged ${merged.merge_sha}` : "not merged"}\n`);
          return OK;
        }
        if (pos[0] === "rerun") {
          if (pos.length !== 2) throw new UsageError("usage: maestro pr rerun <check>");
          ctx = buildCtx(cwd, io.env);
          json(io, await prRerun(ctx, { cwd, check: pos[1]! }));
          return OK;
        }
        if (pos[0] === "watch") {
          const intervalS = parseNumber("interval", v.interval);
          const appearS = parseNumber("appear", v.appear);
          const timeoutMin = parseNumber("timeout", v.timeout);
          ctx = buildCtx(cwd, io.env);
          json(io, await startWatch(ctx, {
            cwd,
            ...(intervalS !== undefined ? { intervalS } : {}),
            ...(appearS !== undefined ? { appearS } : {}),
            ...(timeoutMin !== undefined ? { timeoutMin } : {}),
          }));
          return OK;
        }
        if (typeof v.title !== "string") throw new UsageError("maestro pr create needs --title T");
        if ((v.body === undefined) === (v["body-file"] === undefined)) throw new UsageError("give exactly one of --body B, --body-file F");
        const body = typeof v.body === "string" ? v.body : readFileSync(resolve(cwd, v["body-file"] as string), "utf8");
        ctx = buildCtx(cwd, io.env);
        json(io, await prCreate(ctx, {
          cwd, title: v.title, body,
          ...(typeof v.base === "string" ? { base: v.base } : {}),
          ...(v.draft === true ? { draft: true } : {}),
          ...(v.replace === true ? { replace: true } : {}),
          ...(v["no-closes"] === true ? { closes: false } : {}),
        }));
        return OK;
      }
      case "features": {
        if (pos.length !== 0) throw new UsageError("usage: maestro features [--json]");
        ctx = buildCtx(cwd, io.env);
        const features = listFeatures(ctx.cfg.features);
        if (v.json === true) json(io, { features });
        else {
          const width = Math.max(...features.map(f => f.name.length + 1));
          io.stdout.write(`${features.map(f => `${`${f.name}:`.padEnd(width)} ${f.value ? "on" : "off"} (${f.source})${f.note ? ` ${f.note}` : ""}`).join("\n")}\n`);
        }
        return OK;
      }
      case "queue": {
        const sub = pos[0];
        if (pos.length !== 1 || !["enqueue", "status", "dequeue", "next", "update", "resume", "wait"].includes(sub ?? "")) {
          throw new UsageError("usage: maestro queue enqueue --report-to S | status [--json] | resume [--foreground] [--json] | wait --pr N [--for S] [--json]");
        }
        ctx = buildCtx(cwd, io.env);
        if (sub === "enqueue") {
          if (typeof v["report-to"] !== "string") throw new UsageError("maestro queue enqueue needs --report-to S");
          json(io, await queueEnqueue(ctx, { cwd, reportTo: v["report-to"] }));
          return OK;
        }
        if (sub === "status") {
          const out = await queueStatus(ctx);
          if (v.json === true) json(io, out);
          else io.stdout.write(renderQueueStatus(out));
          return OK;
        }
        if (sub === "resume") {
          const result = await queueResume(ctx, { foreground: v.foreground === true, restartStalled: true, resumeAborted: true });
          if (v.foreground === true && "status" in result && result.status === "started" && result.driver_id) {
            await runQueueDriver(ctx, { driverId: result.driver_id,
              ...(result.recovered > 0 && result.recoveryReason ? { recovery: { count: result.recovered, reason: result.recoveryReason } } : {}) }, { out: line => {
              appendFileSync(join(runsDir(ctx!.cfg), "merge-queue", `${result.driver_id}.log`), line + "\n");
              io.stderr.write(line + "\n");
            } });
          }
          if (v.json === true) json(io, result);
          else if ("disabled" in result) io.stdout.write(`[RESUME] disabled: ${result.next_step}\n`);
          else io.stdout.write(`[RESUME] ${result.status}${"command" in result ? `: ${result.command}` : ""}${"diagnostic" in result && result.diagnostic ? ` (${result.diagnostic})` : ""}\n`);
          return OK;
        }
        if (sub === "wait") {
          const pr = Number(v.pr);
          if (!Number.isInteger(pr) || pr <= 0) throw new UsageError("maestro queue wait needs --pr N");
          const seconds = v.for === undefined ? undefined : Number(v.for);
          if (seconds !== undefined && (!Number.isFinite(seconds) || seconds < 0)) throw new UsageError("maestro queue wait needs nonnegative --for S");
          const result = await queueWait(ctx, { pr, for: seconds });
          if (v.json === true) json(io, result);
          else io.stdout.write(JSON.stringify(result) + "\n");
          return OK;
        }
        if (sub === "dequeue") {
          const pr = typeof v.pr === "string" ? Number(v.pr) : undefined;
          json(io, await queueDequeue(ctx, { pr, cwd }));
          return OK;
        }
        if (sub === "next") {
          if (typeof v.session !== "string") throw new UsageError("maestro queue next needs --session S");
          json(io, await queueNext(ctx, { session: v.session }));
          return OK;
        }
        if (typeof v.pr !== "string") throw new UsageError("maestro queue update needs --pr N");
        let qa: Record<string, unknown> | undefined;
        if (typeof v.qa === "string") {
          let parsed: unknown;
          try { parsed = JSON.parse(v.qa); } catch { throw new UsageError("maestro queue update --qa is not valid JSON"); }
          if (parsed === null || Array.isArray(parsed) || typeof parsed !== "object") throw new UsageError("maestro queue update --qa must be a JSON object");
          qa = parsed as Record<string, unknown>;
        } else if (v.qa === undefined) {
          if (typeof v.state !== "string") throw new UsageError("maestro queue update needs --state S");
        }
        const o: Parameters<typeof queueUpdate>[1] = {
          pr: Number(v.pr),
          ...(typeof v.session === "string" ? { session: v.session } : {}),
          ...(typeof v.state === "string" ? { state: v.state as QueueState } : {}),
          ...(typeof v["tested-tree"] === "string" ? { tested_tree: v["tested-tree"] } : {}),
          ...(typeof v.reason === "string" ? { reason: v.reason } : {}),
          ...(typeof v["base-tree"] === "string" ? { base_tree: v["base-tree"] } : {}),
          ...(typeof v["qa-run-id"] === "string" ? { qa_run_id: v["qa-run-id"] } : {}),
          ...(qa !== undefined ? { qa } : {}),
        };
        json(io, await queueUpdate(ctx, o));
        return OK;
      }
      case "_pr-poll": {
        if (typeof v.repo !== "string" || typeof v.pr !== "string" || typeof v.head !== "string" ||
          typeof v.interval !== "string" || typeof v.appear !== "string" || typeof v["log-prefix"] !== "string") {
          throw new UsageError("usage: maestro _pr-poll --repo o/r --pr N --head SHA --interval S --appear S --log-prefix P");
        }
        const pr = Number(v.pr);
        const intervalSec = Number(v.interval);
        const appearSec = Number(v.appear);
        if (!Number.isInteger(pr) || pr < 1) throw new UsageError(`bad --pr ${v.pr}`);
        if (!Number.isFinite(intervalSec) || intervalSec < 0) throw new UsageError(`bad --interval ${v.interval}`);
        if (!Number.isFinite(appearSec) || appearSec < 0) throw new UsageError(`bad --appear ${v.appear}`);
        ctx = buildCtx(cwd, io.env, "none");
        const pollCtx = ctx;
        const client = prClient({ repo: v.repo, env: io.env });
        const rerunAfter: Record<string, number> = {};
        for (const entry of (v["rerun-after"] as string[] | undefined) ?? []) {
          const i = entry.indexOf("=");
          if (i > 0) rerunAfter[entry.slice(0, i)] = Number(entry.slice(i + 1));
        }
        const report = await poll({
          client, pr, head: v.head,
          intervalMs: intervalSec * 1000,
          appearMs: appearSec * 1000,
          logDir: runsDir(pollCtx.cfg),
          logPrefix: v["log-prefix"],
          rerunAfter,
          untilMerged: v["until-merged"] === true,
          now: pollCtx.now,
          sleep: (ms) => sleep(ms),
          emit: (line) => json(io, line),
          stale: staleBuildCheck({ message: STALE_WATCH_MESSAGE }),
        });
        json(io, { type: "verdict", ...report });
        return report.verdict === "error" ? ERROR : OK;
      }
      case "ports": {
        ctx = buildCtx(io.cwd, io.env, undefined, io.ports);
        const out = await portsFor(ctx, { cwd: io.cwd, services: pos, ...(typeof v.branch === "string" ? { branch: v.branch } : {}) });
        if (v.env === true) {
          for (const [service, port] of Object.entries(out.ports).sort((a, b) => a[1] - b[1])) {
            io.stdout.write(`export ${envVar(service)}=${port}\n`);
          }
        } else json(io, out);
        return OK;
      }
      case "start": {
        if (pos.length > 1 || (pos.length === 0 && typeof v.issue !== "string")) throw new UsageError("usage: maestro start [<branch>] [--issue REF] [--prompt TEXT | --prompt-file F | --prompt -]");
        const mux = parseMux(v.mux);
        const prompt = v.prompt !== undefined || v["prompt-file"] !== undefined || v.issue === undefined ? await promptOf(io, io.cwd, v) : undefined;
        ctx = buildCtx(cwd, io.env, mux, io.ports);
        json(io, await startWork(ctx, {
          ...(pos[0] ? { branch: pos[0] } : {}), ...(prompt !== undefined ? { prompt } : {}),
          ...(typeof v.issue === "string" ? { issue: v.issue } : {}),
          ...(typeof v.base === "string" ? { base: v.base } : {}),
          ...(mux !== undefined ? { mux } : {}),
          ...((v.service as string[] | undefined) !== undefined ? { services: v.service as string[] } : {}),
          ...(typeof v["report-to"] === "string" ? { reportTo: v["report-to"] } : {}),
          ...(v.reopen === true ? { reopen: true } : {}),
        }));
        return OK;
      }
      case "dispatch": {
        if (pos.length !== 1) throw new UsageError("usage: maestro dispatch <role> ...");
        if (v.worktree === true && v["no-worktree"] === true) throw new UsageError("use --worktree or --no-worktree, not both");
        const mux = parseMux(v.mux);
        const brief = await briefOf(io, io.cwd, v);
        const timeoutMin = parseNumber("timeout", v.timeout);
        const tags = parseTags(v.tag);
        ctx = buildCtx(cwd, io.env, mux);
        const worktree = v.worktree === true ? true : v["no-worktree"] === true ? false : undefined;
        if (worktree ?? ctx.cfg.roles[pos[0]!]?.worktree) {
          const checkout = execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { env: io.env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
          if (isDirty(checkout, io.env)) io.stderr.write(`maestro: uncommitted changes in ${checkout} are not in the worktree\n`);
        }
        const out = await dispatch(ctx, {
          role: pos[0]!,
          brief,
          tags,
          cwd,
          controllerCwd: io.cwd,
          detach: v.detach === true,
          setup: v.setup === true,
          test: v.test === true,
          ...(worktree !== undefined ? { worktree } : {}),
          ...(typeof v.tier === "string" ? { tier: v.tier } : {}),
          ...(typeof v.label === "string" ? { label: v.label } : {}),
          ...(timeoutMin !== undefined ? { timeoutMin } : {}),
          ...(typeof v.task === "string" ? { task: v.task } : {}),
        });
        if ("result" in out && out.result === "lease busy") {
          leaseBusyDiagnostic(io);
        }
        if ("result" in out) leaseWaitDiagnostic(io, out);
        json(io, out);
        return "status" in out && out.status !== "waiting_lease" ? reportCode(out) : "questions" in out ? QUESTIONS : OK;
      }
      case "wait": {
        if (pos.length < 1) throw new UsageError("usage: maestro wait <run>... [--for SEC]");
        const forSec = parseNumber("for", v.for);
        ctx = buildCtx(cwd, io.env);
        const out = await wait(ctx, pos, forSec);
        for (const report of out.reports) if ("result" in report) leaseWaitDiagnostic(io, report);
        json(io, out);
        if (out.questions.length) return QUESTIONS;
        if (out.tasks.some(WAKING)) return TASKS;
        if (out.pending.length) return PENDING;
        return out.reports.some((r) => r.status !== "done") ? ERROR : OK;
      }
      case "resume": {
        if (pos.length !== 1) throw new UsageError("usage: maestro resume <run> (--brief …) [--mux none|cmux] [--detach]");
        const mux = parseMux(v.mux);
        const brief = await briefOf(io, io.cwd, v);
        const timeoutMin = parseNumber("timeout", v.timeout);
        ctx = buildCtx(cwd, io.env, mux);
        const out = await resume(ctx, {
          runId: pos[0]!,
          brief,
          detach: v.detach === true,
          ...(mux !== undefined ? { mux } : {}),
          ...(timeoutMin !== undefined ? { timeoutMin } : {}),
        });
        if ("result" in out && out.result === "lease busy") leaseBusyDiagnostic(io);
        if ("result" in out) leaseWaitDiagnostic(io, out);
        json(io, out);
        return "status" in out ? reportCode(out) : "questions" in out ? QUESTIONS : OK;
      }
      case "stop": {
        if (pos.length < 1) throw new UsageError("usage: maestro stop <run>... [--reason R]");
        ctx = buildCtx(cwd, io.env);
        const queued = pos.filter(id => {
          const run = ctx!.store.getRun(id), attempt = ctx!.store.attempts(id).at(-1);
          return run?.status === "waiting_lease" && attempt?.launched_at === undefined && run.concluded_at === undefined;
        });
        const out = await stop(ctx, pos, typeof v.reason === "string" ? v.reason : undefined);
        for (const id of queued) if (out.stopped.includes(id)) io.stderr.write(`Stopped run ${id} while it was waiting for a host lease; queue entry removed.\n`);
        json(io, out);
        return OK;
      }
      case "status": {
        ctx = buildCtx(cwd, io.env);
        json(io, await status(ctx, { ids: pos, active: v.active === true }));
        return OK;
      }
      case "inbox": {
        if (pos.length) throw new UsageError("usage: maestro inbox [--run R] [--all]");
        ctx = buildCtx(cwd, io.env);
        const items = readInbox(ctx.store, { kind: "controller", checkout: controllerCheckout(io.cwd) }, ctx.now(), {
          all: v.all === true,
          ...(typeof v.run === "string" ? { run: v.run } : {}),
        });
        json(io, presentInbox(items));
        return OK;
      }
      case "answer": {
        if (pos.length !== 1) throw new UsageError("usage: maestro answer <question-id> (--text T | --file F)");
        const text = await messageTextOf(io.cwd, v);
        ctx = buildCtx(cwd, io.env);
        try {
          json(io, answer(ctx.store, { kind: "controller", checkout: controllerCheckout(io.cwd) }, pos[0]!, text, ctx.now(), runsDir(ctx.cfg)));
          return OK;
        } catch (e) {
          if (e instanceof InboxError) {
            io.stderr.write(`maestro: ${e.message}\n`);
            return USAGE_ERR;
          }
          throw e;
        }
      }
      case "send": {
        if (pos.length !== 1) throw new UsageError("usage: maestro send <run> --kind note|fix-request|stop (--text T | --file F)");
        const kind = v.kind;
        if (kind !== "note" && kind !== "fix-request" && kind !== "stop") {
          throw new UsageError(`bad --kind ${String(kind)}; use note, fix-request or stop`);
        }
        const text = await messageTextOf(io.cwd, v);
        ctx = buildCtx(cwd, io.env);
        try {
          const out = send(ctx.store, { kind: "controller", checkout: controllerCheckout(io.cwd) }, pos[0]!, kind, text, ctx.now(), runsDir(ctx.cfg));
          if (kind === "stop") await stop(ctx, [pos[0]!], text);
          json(io, out);
          return OK;
        } catch (e) {
          if (e instanceof InboxError) {
            io.stderr.write(`maestro: ${e.message}\n`);
            return USAGE_ERR;
          }
          throw e;
        }
      }
      case "costs": {
        const by = (typeof v.by === "string" ? v.by : "tier") as string;
        if (by !== "tier" && by !== "model" && by !== "runtime" && !(by.startsWith("tag:") && by.length > 4)) {
          throw new UsageError(`bad --by ${by}; use tier, model, runtime or tag:K`);
        }
        const tags = parseTags(v.tag);
        ctx = buildCtx(cwd, io.env);
        const rows = costRows(ctx.cfg, ctx.store, {
          by: by as CostBy,
          tags: Object.keys(tags).length ? tags : undefined,
          since: typeof v.since === "string" ? v.since : undefined,
        });
        if (v.json === true) json(io, rows);
        else io.stdout.write(costTable(rows, ctx.cfg.billing) + "\n");
        return OK;
      }
      case "_queue-drive": {
        if (pos.length || typeof v.id !== "string") throw new UsageError("usage: maestro _queue-drive --id DRIVER_ID");
        ctx = buildCtx(cwd, io.env);
        let recovery: { count: number; reason: string } | undefined;
        try {
          const raw = ctx.env.MAESTRO_QUEUE_RECOVERY;
          if (raw) {
            const parsed = JSON.parse(raw) as { count?: unknown; reason?: unknown };
            if (typeof parsed.count === "number" && Number.isInteger(parsed.count) && parsed.count > 0 && typeof parsed.reason === "string") {
              recovery = { count: parsed.count, reason: parsed.reason };
            }
          }
        } catch { /* malformed optional recovery metadata is ignored */ }
        delete ctx.env.MAESTRO_QUEUE_RECOVERY;
        await runQueueDriver(ctx, { driverId: v.id, ...(recovery ? { recovery } : {}) });
        return OK;
      }
      case "_lease": {
        const operation = pos[0];
        if (operation !== "adopt" && operation !== "release") throw new UsageError("usage: maestro _lease adopt --pid PID|release");
        const id = io.env.MAESTRO_LEASE_ID;
        const proof = io.env.MAESTRO_LEASE_PROOF;
        if (!id || !/^\d+$/.test(id) || !proof) throw new UsageError("_lease requires MAESTRO_LEASE_ID and MAESTRO_LEASE_PROOF");
        const dbPath = leaseDbPath(io.env, homedir);
        const deps: LeaseDeps = {
          env: io.env, homedir, now: Date.now, procStart, bootId,
          readMounts,
          hostProbe: realHostProbe(),
        };
        if (operation === "release") {
          if (pos.length !== 1 || v.pid !== undefined) throw new UsageError("usage: maestro _lease release");
          releaseLease(dbPath, deps, proof);
          return OK;
        }
        if (pos.length !== 1 || typeof v.pid !== "string" || !/^\d+$/.test(v.pid)) throw new UsageError("usage: maestro _lease adopt --pid PID");
        return adoptLease(dbPath, deps, Number(id), proof, Number(v.pid)).updated ? OK : ERROR;
      }
      case "_sample": {
        const kind = v.kind, index = Number(v.index), attempt = Number(v.attempt);
        const loadThreshold = v["load-threshold"] === undefined ? undefined : Number(v["load-threshold"]);
        if (v["load-threshold"] !== undefined && (!Number.isFinite(loadThreshold) || loadThreshold! <= 0)) throw new UsageError("--load-threshold must be a finite positive number");
        if (pos.length < 1 || typeof v.artifact !== "string" || typeof v.run !== "string" || typeof v.checkout !== "string" ||
            (kind !== "setup" && kind !== "prepare" && kind !== "test") || !Number.isInteger(index) || index < 0 || !Number.isInteger(attempt) || attempt < 1) {
          throw new UsageError("usage: maestro _sample --kind setup|prepare|test --index N --artifact PATH --run ID --attempt N --checkout PATH -- COMMAND");
        }
        const reader = process.platform === "darwin"
          ? createDarwinReader({ run: (args) => {
            try { return { stdout: execFileSync("ps", args, { encoding: "utf8" }), status: 0 }; }
            catch (error) {
              const failure = error as { stdout?: string; status?: number };
              return { stdout: failure.stdout ?? "", status: failure.status ?? 1 };
            }
          } })
          : createLinuxReader();
        const command = pos.length === 1 ? pos[0]! : pos.map((part) => `'${part.replaceAll("'", "'\\''")}'`).join(" ");
        const startedAt = Date.now();
        const loadPath = v["load-trail"];
        const artifact = await sampleCommand({ command, cwd: io.cwd, env: io.env, reader, clock: { now: () => performance.now(), sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)) },
          ...(loadThreshold !== undefined && typeof loadPath === "string" ? { loadTrail: { probe: realHostProbe(), threshold: loadThreshold, epochNow: () => Date.now(), onObservation: (observation) => appendLoadObservation(loadPath, observation) } } : {}) });
        Object.assign(artifact, {
          version: 1, run_id: v.run, attempt_n: attempt, checkout: v.checkout, kind, command_index: index, started_at: startedAt, ended_at: Date.now(),
          wall_ms: artifact.wallMs, cpu_ms: artifact.cpuMs, cpu_ratio: artifact.cpuRatio,
          peak_rss_bytes: artifact.peakRssBytes, exit_code: artifact.exitCode ?? null, exit_signal: artifact.exitSignal ?? null,
          method: process.platform === "darwin" ? "darwin-ps" : "linux-proc",
        });
        await writeSampleArtifact(v.artifact, artifact);
        return artifact.exitCode ?? (artifact.exitSignal ? 128 + ((osConstants.signals as Record<string, number>)[artifact.exitSignal] ?? 0) : OK);
      }
      case "_lease-wait": {
        if (pos.length !== 1) throw new UsageError("usage: maestro _lease-wait <run>");
        ctx = buildCtx(cwd, io.env);
        const run = ctx.store.getRun(pos[0]!);
        const attempt = run ? ctx.store.attempts(run.id).at(-1) : undefined;
        if (!run || run.concluded_at !== undefined || run.status !== "waiting_lease" || !attempt || attempt.launched_at !== undefined) return OK;
        await leaseWait(ctx, run.id);
        return OK;
      }
      case "tune":
      case "balance-agents": {
        const deprecated = cmd === "balance-agents";
        if (pos.length) throw new UsageError(`usage: maestro ${deprecated ? "balance-agents" : "tune"} [--dry-run] [--json] [--set runtime=weight]... [--clear runtime]...`);
        const set: Record<string, number> = Object.create(null) as Record<string, number>;
        for (const item of (v.set as string[] | undefined) ?? []) {
          const match = /^([^=]+)=([^=]+)$/.exec(item);
          if (!match || match[2]!.trim() === "") throw new UsageError(`bad --set ${item}; use runtime=positive-weight`);
          const weight = Number(match[2]);
          if (!Number.isFinite(weight) || weight <= 0) throw new UsageError(`bad --set ${item}; use a positive number`);
          set[match[1]!] = weight;
        }
        ctx = buildCtx(cwd, io.env);
        const now = ctx.now();
        const grokConfigured = subscriptions(ctx.cfg.billing).has("grok");
        if (deprecated) io.stderr.write("balance-agents is deprecated; use maestro tune\n");
        if (!deprecated && grokConfigured) io.stderr.write("grok: live probe skipped; dispatch and maestro mcp refresh it\n");
        const result = await tune(ctx.cfg, ctx.store, budgetRefresherFor(ctx), { dryRun: v["dry-run"] === true, set, clear: (v.clear as string[] | undefined) ?? [], now, grok: "skip" });
        if (v.json === true) json(io, result);
        else io.stdout.write(tuneTable(result, now) + "\n");
        return OK;
      }
      case "_run": {
        const spec = pos[0] ?? "";
        const slash = spec.lastIndexOf("/");
        const n = Number(spec.slice(slash + 1));
        if (pos.length !== 1 || slash < 1 || !Number.isInteger(n) || n < 1) throw new UsageError("usage: maestro _run <run>/<n>");
        // Just the store, not the full Ctx: loadConfig() would make the runner fail on any config
        // or dist/agents skew, killing a run that config has nothing to do with.
        runStore = openStore(join(findMainCheckout(cwd), ".maestro", "maestro.db"));
        const runId = spec.slice(0, slash);
        if (!runStore.getAttempt(runId, n)) throw new UsageError(`no such attempt ${spec}`);
        const view = (io.stdout as { isTTY?: boolean }).isTTY || io.env.MAESTRO_VIEW === "1" ? io.stdout : undefined;
        const code = await runAttempt({ store: runStore, runId, n, now: Date.now, ...(view ? { view } : {}) });
        return code === 0 ? OK : ERROR;
      }
      case "_agent-event": {
        const spec = pos[0] ?? "";
        const slash = spec.lastIndexOf("/");
        const n = Number(spec.slice(slash + 1));
        if (pos.length !== 2 || slash < 1 || !Number.isInteger(n) || n < 1 || !pos[1]) return OK;
        let detail = typeof v.detail === "string" ? v.detail : "";
        if (v["detail-from-stdin"] === true) {
          try {
            const payload = JSON.parse(await readAll(io.stdin ?? process.stdin));
            detail = payload && typeof payload === "object"
              ? typeof payload.agent_type === "string" ? payload.agent_type
                : typeof payload.subagentType === "string" ? payload.subagentType : ""
              : "";
          } catch { detail = ""; }
        }
        ctx = buildCtx(cwd, io.env, "none");
        const runId = spec.slice(0, slash);
        const found = attemptMux({ cfg: ctx.cfg, store: ctx.store, env: io.env, runId, n });
        if (!found) return OK;
        const { mux, ref, attempt } = found;
        const tasks: Promise<void>[] = [];
        if (mux.capabilities.has("agent") && mux.agentEvent && (attempt.runtime === "claude" || attempt.runtime === "codex" || attempt.runtime === "opencode" || attempt.runtime === "grok")) {
          tasks.push(Promise.resolve().then(() => mux.agentEvent!(ref, { source: attempt.runtime as "claude" | "codex" | "opencode" | "grok", event: pos[1]! })));
        }
        if (pos[1] === "SubagentStart" && mux.capabilities.has("notify") && mux.notify) {
          const role = ctx.store.getRun(runId)?.role;
          if (role) {
            tasks.push(Promise.resolve().then(() => mux.notify!(ref, { title: `maestro: ${role} spawned a subagent`, body: noticeBody(detail), level: "info" })));
          }
        }
        await Promise.allSettled(tasks);
        return OK;
      }
      case "ux":
        return runUx(io, pos, v);
      default:
        throw new UsageError(`unknown command ${cmd}`);
    }
  } finally {
    ctx?.store.close();
    runStore?.close();
  }
}

/** Runs the CLI and returns its exit code (0 ok, 1 run error, 2 usage/config/routing/mux, 3 pending, 4 questions, 5 tasks). */
export async function main(argv: string[], io: IO): Promise<number> {
  const [cmd, ...rawRest] = argv;
  let rest = rawRest;
  let commandTail: string[] | undefined;
  if (cmd === "lease") {
    const separator = rawRest.indexOf("--");
    if (separator >= 0) { rest = rawRest.slice(0, separator); commandTail = rawRest.slice(separator + 1); }
  }
  if (cmd === "_agent-event") {
    try { return await runCommand(cmd, rest, io); } catch { return OK; }
  }
  try {
    if (cmd === undefined || cmd === "--help" || cmd === "-h" || cmd === "help") {
      (cmd === undefined ? io.stderr : io.stdout).write(USAGE + "\n");
      return cmd === undefined ? USAGE_ERR : OK;
    }
    if (!isCommand(cmd)) throw new UsageError(`unknown command ${cmd}`);
    return await runCommand(cmd, rest, io, commandTail);
  } catch (e) {
    if (e instanceof GateError) {
      if (cmd === "feature" && rest.includes("--json")) json(io, serializeGateError(e));
      else io.stderr.write(`ERROR [${e.code}]: ${e.message}\n${e.path ? `PATH: ${e.path}\n` : ""}${e.current_revision_hash ? `CURRENT REVISION: sha256:${e.current_revision_hash}\n` : ""}${e.verdict_revision_hash ? `VERDICT REVISION: sha256:${e.verdict_revision_hash}\n` : ""}${e.code === "pre_opt_in_classification" ? "No critic dispatched. No human verdict accepted. Restore repository history/store access, then retry feature gate.\n" : ""}`);
      return ERROR;
    }
    if (e instanceof TaskError) {
      io.stderr.write(`maestro: ${e.message}\n`);
      return USAGE_ERR;
    }
    if (e instanceof UsageError || e instanceof RoutingError) {
      io.stderr.write(`maestro: ${e.message}\n`);
      if (e instanceof UsageError) io.stderr.write(USAGE + "\n");
      return USAGE_ERR;
    }
    if (e instanceof ConfigError) {
      io.stderr.write(e.messages.map((m) => `maestro: ${m}\n`).join(""));
      return USAGE_ERR;
    }
    if (e instanceof FeatureError) {
      io.stderr.write(`maestro: ${e.message}\n`);
      return ERROR;
    }
    if (e instanceof MuxUnavailable) {
      io.stderr.write(`maestro: multiplexer unavailable: ${e.message}\n`);
      return USAGE_ERR;
    }
    if (e instanceof TrackerError || e instanceof TrackerUnavailable || e instanceof UxError) {
      io.stderr.write(`maestro: ${e.message}\n`);
      return ERROR;
    }
    io.stderr.write(`maestro: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`);
    return ERROR;
  }
}

// Bootstrap: the one place the CLI reads process.env (the allowed boundary);
// everything below receives `env` as an argument.
const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(realpathSync(entry)).href) {
  const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined));
  process.exitCode = await main(process.argv.slice(2), { stdout: process.stdout, stderr: process.stderr, env, cwd: process.cwd() });
}

