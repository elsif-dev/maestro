import { readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import type { Parsed } from "../runtimes/runtime.ts";
import { prepareFailure } from "./prepare.ts";
import type { Attempt, Cohort, Run, RunStatus, Tokens } from "../store/store.ts";
import type { LoadVerdict } from "../lease/load-verdict.ts";
import { reportWorktree, type ReportWorktree } from "../worktree/state.ts";

export type Outcome = "done" | "error" | "model_unavailable" | "context_exceeded" | "rate_limited" | "provider_error" | "stopped" | "timeout" | "never_started";
export type FinalStatus = Exclude<RunStatus, "pending" | "running" | "waiting_lease">;

export type AttemptSummary = { n: number; tier: string; model: string; outcome: Outcome; reason: string | null };

/** The spec's Report JSON, keys in the spec's order. */
export type Report = {
  run_id: string;
  status: FinalStatus;
  role: string;
  requested_tier: string;
  tier: string;
  runtime: string;
  model: string;
  fell_back: boolean;
  fell_back_reason: string | null;
  tier_reason: string | null;
  session_id: string | null;
  result: string;
  tokens: Tokens;
  /** null when any attempt's price is unknown. */
  cost_usd: number | null;
  duration_s: number;
  lease_wait_s: number;
  attempts: AttemptSummary[];
  /** The last attempt's log, relative to the main checkout. */
  log: string;
  /** Whether the worker inbox MCP server was injected into the last attempt. */
  inbox: "ok" | "unavailable";
  worktree: ReportWorktree | null;
  cohort?: Cohort;
  cohort_identity?: string | null;
  load_failure?: LoadVerdict;
};

export type UnknownRunReport = { run_id: string; status: "error"; result: "unknown run" };

export const REPORT_KEYS: (keyof Report)[] = [
  "run_id", "status", "role", "requested_tier", "tier", "runtime", "model", "fell_back", "fell_back_reason", "tier_reason",
  "session_id", "result", "tokens", "cost_usd", "duration_s", "lease_wait_s", "attempts", "log", "inbox", "worktree", "cohort", "cohort_identity", "load_failure",
];

/** Detects the worker inbox MCP injection from an attempt's recorded argv/env, since that is the
 * only evidence that survives to report-building time. An adapter that ignores `CommandSpec.inbox`
 * (or an unknown runtime) leaves no such evidence, and the report says so rather than guessing. */
function inboxOf(a: Attempt): "ok" | "unavailable" {
  switch (a.runtime) {
    case "claude":
      return a.argv.includes("--mcp-config") ? "ok" : "unavailable";
    case "codex":
      return a.argv.some((x) => x.startsWith("mcp_servers.maestro.command=")) ? "ok" : "unavailable";
    case "opencode": {
      let parsed: unknown;
      try {
        parsed = JSON.parse(a.env.OPENCODE_CONFIG_CONTENT ?? "{}");
      } catch {
        parsed = undefined;
      }
      const servers = (parsed as { mcp?: { servers?: Record<string, unknown> } } | undefined)?.mcp?.servers;
      return servers !== undefined && Object.hasOwn(servers, "maestro") ? "ok" : "unavailable";
    }
    case "grok":
      return a.argv.some((arg, i) => arg === "--allow" && a.argv[i + 1] === "MCPTool(maestro__inbox)") ? "ok" : "unavailable";
    default:
      return "unavailable";
  }
}

/** The stop reason recorded on an attempt whose worker never started. */
export const NEVER_STARTED = "never started";
/** The stop reason recorded when the pane is definitely gone mid-run. */
export const PANE_CLOSED = "pane closed";

export const unknownRun = (run_id: string): UnknownRunReport => ({ run_id, status: "error", result: "unknown run" });

/** Stops that mean the run broke rather than that someone ended it. */
const brokenStop = (reason: string): boolean =>
  reason === PANE_CLOSED || reason.startsWith("signal:") || reason.startsWith("host failed") ||
  ["lease wait exceeded", "lease busy", "lease lost", "lease wider than capacity"].includes(reason);

/** A user stop (Task 10's `stop`) is recorded as `stop` or `stop: <reason>`. */
export const isUserStop = (reason: string): boolean => reason === "stop" || reason.startsWith("stop: ");

/** The stop reason as the report shows it: a user stop without its `stop: ` prefix. */
export const shownStopReason = (reason: string): string => (reason.startsWith("stop: ") ? reason.slice(6) : reason);

/** How an ended attempt went. `parsed` is its log's parse (unused for stopped attempts). */
export function outcomeOf(a: Attempt, parsed: Parsed): Outcome {
  if (a.stop_reason !== undefined) {
    if (isUserStop(a.stop_reason)) return "stopped";
    if (a.stop_reason === NEVER_STARTED) return "never_started";
    if (a.stop_reason === "timeout") return "timeout";
    return brokenStop(a.stop_reason) ? "error" : "stopped";
  }
  if (a.exit_code === 0 && !parsed.isError) return "done";
  if (parsed.errorKind === "model_unavailable" || parsed.errorKind === "context_exceeded" || parsed.errorKind === "rate_limited" || parsed.errorKind === "provider_error") return parsed.errorKind;
  return "error";
}

export function statusOf(o: Outcome): FinalStatus {
  return o === "model_unavailable" || o === "context_exceeded" || o === "rate_limited" || o === "provider_error" ? "error" : o;
}

/** The runner's own last words, for a never_started report: mux `none` sends the
 * runner's stdout/stderr to a view.log beside the attempt's jsonl log. */
function neverStartedResult(a: Attempt): string {
  let text: string;
  try {
    text = readFileSync(join(dirname(a.log_path), `${a.run_id}.${a.n}.view.log`), "utf8");
  } catch {
    return "worker never started";
  }
  const trimmed = text.trim();
  return trimmed ? `worker never started: ${trimmed.slice(-500)}` : "worker never started";
}

function resultOf(a: Attempt, parsed: Parsed, outcome: Outcome): string {
  if (outcome === "never_started") return neverStartedResult(a);
  if (["lease wait exceeded", "lease busy", "lease lost", "lease wider than capacity"].includes(a.stop_reason ?? "")) return a.stop_reason!;
  if (a.stop_reason !== undefined) return `killed: ${shownStopReason(a.stop_reason)}`;
  if (parsed.result) return parsed.result;
  if (a.exit_code === undefined || a.exit_code === 0) return "";
  return prepareFailure(a.log_path) ?? `exit ${a.exit_code}`;
}

const ZERO: Tokens = { input: 0, output: 0, cache_read: 0, cache_write: 0 };

/**
 * The report a run concludes with, built from the store alone. `parse` gives an
 * attempt's parsed log; `mainCheckout` makes the log path relative.
 */
export function buildReport(
  run: Run,
  attempts: Attempt[],
  parse: (a: Attempt) => Parsed,
  mainCheckout: string,
  now: number,
): Report {
  const last = attempts[attempts.length - 1]!;
  const parsed = attempts.map(parse);
  const lastParsed = parsed[parsed.length - 1]!;
  const summaries: AttemptSummary[] = attempts.map((a, i) => ({
    n: a.n,
    tier: a.tier,
    model: a.model,
    outcome: outcomeOf(a, parsed[i]!),
    reason: a.fallback_reason ?? null,
  }));
  const outcome = summaries[summaries.length - 1]!.outcome;
  const tokens = { ...ZERO };
  let cost: number | null = 0;
  for (const a of attempts) {
    for (const k of Object.keys(ZERO) as (keyof Tokens)[]) tokens[k] += a.tokens?.[k] ?? 0;
    // An attempt that never produced tokens costs nothing; one with tokens but no cost has an unknown price.
    if (a.tokens === undefined) continue;
    cost = cost === null || a.cost_usd === undefined ? null : cost + a.cost_usd;
  }
  const fellBack = [...attempts].reverse().find((a) => a.fallback_reason !== undefined);
  const end = last.ended_at ?? now;
  const leaseWaitMs = run.lease_wait_ms ?? 0;
  const roundedLeaseWait = Math.round(leaseWaitMs / 100) / 10;
  let loadFailure: LoadVerdict | undefined;
  if (statusOf(outcome) !== "done" && last.load_reason !== undefined) {
    let matchingReading: LoadVerdict["matchingReading"];
    try { matchingReading = last.load_matching_reading === undefined ? undefined : JSON.parse(last.load_matching_reading); } catch { matchingReading = undefined; }
    loadFailure = { attributable: last.load_attributable === true, reason: last.load_reason,
      failureAt: last.failure_at ?? null, ...(matchingReading ? { matchingReading } : {}) };
  }
  return {
    run_id: run.id,
    status: statusOf(outcome),
    role: run.role,
    requested_tier: run.requested_tier,
    tier: last.tier,
    runtime: last.runtime,
    model: last.model,
    fell_back: fellBack !== undefined,
    fell_back_reason: fellBack?.fallback_reason ?? null,
    tier_reason: run.tier_reason ?? null,
    session_id: last.session_id ?? lastParsed.sessionId ?? null,
    result: resultOf(last, lastParsed, outcome),
    tokens,
    cost_usd: cost,
    duration_s: Math.max(0, Math.round((end - run.created_at - leaseWaitMs) / 100) / 10),
    lease_wait_s: roundedLeaseWait,
    attempts: summaries,
    log: relative(mainCheckout, last.log_path),
    inbox: inboxOf(last),
    worktree: reportWorktree(run.worktree),
    ...(run.had_host_prefix ? { cohort: run.cohort ?? "brokered", cohort_identity: run.cohort_identity ?? null } : {}),
    ...(loadFailure ? { load_failure: loadFailure } : {}),
  };
}
