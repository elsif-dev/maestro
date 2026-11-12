import { existsSync, readFileSync } from "node:fs";
import type { Ctx } from "./launch.ts";
import { NEVER_STARTED, outcomeOf } from "./report.ts";
import { loadTrailPath } from "./prepare.ts";
import { runtimeFor } from "../runtimes/index.ts";
import type { Attempt, Run } from "../store/store.ts";
import { resolveLoadVerdict, type LoadObservation, type LoadVerdict } from "../lease/load-verdict.ts";

export function resolveAttemptLoadVerdict(ctx: Ctx, run: Run, attempt: Attempt): Attempt {
  if (attempt.load_reason !== undefined) return attempt;
  const contents = existsSync(attempt.log_path) ? readFileSync(attempt.log_path, "utf8") : "";
  const outcome = outcomeOf(attempt, runtimeFor(attempt.runtime).parse(contents));
  const hostFailure = attempt.stop_reason?.startsWith("host failed:") === true && attempt.started_at === undefined;
  const eligible = (outcome === "timeout" && attempt.launched_at !== undefined) || outcome === "never_started" || hostFailure;
  const failureAt = outcome === "timeout" || outcome === "never_started"
    ? attempt.failure_at ?? attempt.stop_requested_at ?? null
    : hostFailure ? attempt.failure_at ?? attempt.ended_at ?? null : null;
  let trail: LoadObservation[] = [];
  try {
    const value: unknown = JSON.parse(readFileSync(loadTrailPath(attempt.log_path), "utf8"));
    if (Array.isArray(value)) trail = value as LoadObservation[];
  } catch { /* Missing or malformed trail is an empty trail. */ }
  const instant = attempt.failure_at === undefined ? null : {
    at: attempt.failure_at,
    valid: attempt.failure_reading_valid === true,
    ...(attempt.failure_load1 !== undefined ? { load1: attempt.failure_load1 } : {}),
    ...((attempt.failure_threshold ?? attempt.load_threshold) !== undefined ? { threshold: attempt.failure_threshold ?? attempt.load_threshold } : {}),
  };
  const verdict: LoadVerdict = resolveLoadVerdict(eligible, failureAt, trail, instant);
  const matchingReading = verdict.matchingReading ? JSON.stringify(verdict.matchingReading) : undefined;
  ctx.store.casAttempt(run.id, attempt.n, { load_reason: undefined }, {
    load_attributable: verdict.attributable, load_reason: verdict.reason,
    load_matching_reading: matchingReading,
  });
  return ctx.store.getAttempt(run.id, attempt.n) ?? attempt;
}

export function failureReading(probe: { load1(): number | null }, threshold: number | undefined, at: number): Pick<Attempt, "failure_at" | "failure_reading_valid" | "failure_load1" | "failure_threshold"> {
  if (threshold === undefined || !Number.isFinite(threshold) || threshold <= 0) return { failure_at: at, failure_reading_valid: false };
  try {
    const load1 = probe.load1();
    const valid = typeof load1 === "number" && Number.isFinite(load1) && load1 >= 0;
    return { failure_at: at, failure_reading_valid: valid, failure_threshold: threshold, ...(valid ? { failure_load1: load1 } : {}) };
  } catch {
    return { failure_at: at, failure_reading_valid: false, failure_threshold: threshold };
  }
}
