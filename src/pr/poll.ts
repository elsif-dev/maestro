import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TrackerError, TrackerUnavailable } from "../tracker/tracker.ts";
import { judge, withRerunWindow, type Check, type Verdict } from "./checks.ts";
import type { prClient } from "./github-pr.ts";
import { trimLog } from "./logs.ts";

export type VerdictReport = {
  verdict: Verdict;
  pr: number;
  url: string;
  head: string;
  checks: { name: string; conclusion: string; url: string; log?: string; workflow_run?: number; base?: "pass" | "fail" | "none" }[];
  pending: string[];
  review_decision: string | null;
  message?: string;
  merge_sha?: string;
};

const MAX_BACKOFF_MS = 300_000;

/**
 * Transient: worth retrying. A `gh auth login` message, or a 401/bad-credentials
 * response, means the auth itself is broken, not a blip.
 */
function isTransient(e: unknown): boolean {
  const message = e instanceof Error ? e.message : String(e);
  if (/auth login/i.test(message)) return false;
  if (/bad credentials/i.test(message) || /http\s+401\b/i.test(message)) return false;
  if (e instanceof TrackerUnavailable) return true;
  if (e instanceof TrackerError && e.code === "rate_limited") return true;
  return /HTTP 5\d\d/.test(message);
}

function baseState(name: string, baseChecks: Check[]): "pass" | "fail" | "none" {
  const match = baseChecks.find((c) => c.name === name);
  if (!match) return "none";
  return match.state === "pass" ? "pass" : match.state === "fail" ? "fail" : "none";
}

export async function poll(o: {
  client: ReturnType<typeof prClient>;
  pr: number;
  head: string;
  intervalMs: number;
  appearMs: number;
  logDir: string;
  logPrefix: string;
  rerunAfter?: Record<string, number>;
  untilMerged?: boolean;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  emit: (line: object) => void;
  stale?: () => string | undefined;
}): Promise<VerdictReport> {
  const start = o.now();
  let backoff = o.intervalMs;

  async function terminal(verdict: Verdict, pr: { url: string; mergeSha?: string | null }, checks: VerdictReport["checks"], pending: string[]): Promise<VerdictReport> {
    const review_decision = await o.client.reviewDecision(o.pr);
    return { verdict, pr: o.pr, url: pr.url, head: o.head, checks, pending, review_decision, ...(verdict === "merged" && pr.mergeSha ? { merge_sha: pr.mergeSha } : {}) };
  }

  for (;;) {
    const staleMessage = o.stale?.();
    if (staleMessage) return { verdict: "error", pr: o.pr, url: "", head: o.head, checks: [], pending: [], review_decision: null, message: staleMessage };
    try {
      const pull = await o.client.get(o.pr);
      if (pull.merged) return await terminal("merged", pull, [], []);
      if (pull.state === "closed") return await terminal("closed", pull, [], []);
      if (pull.head !== o.head) return await terminal("head_moved", pull, [], []);
      const checks = withRerunWindow(await o.client.checks(o.head), o.rerunAfter);
      backoff = o.intervalMs;

      const elapsedMs = o.now() - start;
      const verdict = judge(checks, { elapsedMs, appearMs: o.appearMs });
      const pendingNames = checks.filter((c) => c.state === "pending").map((c) => c.name);
      o.emit({
        type: "tick",
        at: o.now(),
        pass: checks.filter((c) => c.state === "pass").length,
        fail: checks.filter((c) => c.state === "fail").length,
        pending: pendingNames.length,
      });

      if (verdict === "pending") {
        await o.sleep(o.intervalMs);
        continue;
      }

      if (verdict === "red") {
        const failing = checks.filter((c) => c.state === "fail");
        const baseSha = await o.client.commitSha(pull.base);
        const baseChecks = await o.client.checks(baseSha);
        const reportChecks: VerdictReport["checks"] = [];
        for (const c of failing) {
          const entry: VerdictReport["checks"][number] = {
            name: c.name,
            conclusion: c.conclusion,
            url: c.url,
            ...(c.workflow_run !== undefined ? { workflow_run: c.workflow_run } : {}),
            base: baseState(c.name, baseChecks),
          };
          if (c.job_id !== undefined) {
            try {
              const log = await o.client.jobLog(c.job_id);
              const path = join(o.logDir, `${o.logPrefix}.${c.job_id}.log`);
              mkdirSync(o.logDir, { recursive: true });
              writeFileSync(path, trimLog(log));
              entry.log = path;
            } catch {
              // A log download failure is non-fatal: report the check without its log rather
              // than retrying the whole tick.
            }
          }
          reportChecks.push(entry);
        }
        return await terminal("red", pull, reportChecks, pendingNames);
      }

      if (o.untilMerged && (verdict === "green" || verdict === "no_checks")) {
        await o.sleep(o.intervalMs);
        continue;
      }

      return await terminal(verdict, pull, [], []);
    } catch (e) {
      if (!isTransient(e)) {
        const message = e instanceof Error ? e.message : String(e);
        return { verdict: "error", pr: o.pr, url: "", head: o.head, checks: [], pending: [], review_decision: null, message };
      }
      await o.sleep(backoff);
      backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
    }
  }
}
