export type Check = {
  name: string;
  state: "pass" | "fail" | "pending";
  conclusion: string;
  url: string;
  job_id?: number;
  workflow_run?: number;
  started_at?: string;
};

export type Verdict = "green" | "red" | "merged" | "closed" | "head_moved" | "no_checks" | "error";

export function fromCheckRun(r: {
  name: string;
  status: string;
  conclusion: string | null;
  details_url: string | null;
  html_url: string;
  started_at?: string | null;
}): Check {
  const conclusion = r.conclusion ?? "";
  const state = ["success", "neutral", "skipped"].includes(conclusion)
    ? "pass"
    : ["failure", "timed_out", "cancelled", "action_required", "startup_failure"].includes(conclusion)
      ? "fail"
      : "pending";
  const url = r.details_url ?? r.html_url;
  const ids = /\/actions\/runs\/(\d+)\/job(?:s)?\/(\d+)/.exec(r.details_url ?? "")
    ?? /\/actions\/runs\/(\d+)\/job(?:s)?\/(\d+)/.exec(r.html_url);
  return {
    name: r.name,
    state,
    conclusion,
    url,
    ...(ids ? { workflow_run: Number(ids[1]), job_id: Number(ids[2]) } : {}),
    ...(r.started_at ? { started_at: r.started_at } : {}),
  };
}

export function fromStatus(s: { context: string; state: string; target_url: string | null }): Check {
  return {
    name: s.context,
    state: s.state === "success" ? "pass" : s.state === "failure" || s.state === "error" ? "fail" : "pending",
    conclusion: s.state,
    url: s.target_url ?? "",
  };
}

export function latest(checks: Check[]): Check[] {
  const byName = new Map<string, Check>();
  for (const check of checks) {
    const existing = byName.get(check.name);
    if (!existing || (check.started_at ?? "") >= (existing.started_at ?? "")) byName.set(check.name, check);
  }
  return [...byName.values()];
}

export function judge(checks: Check[], o: { elapsedMs: number; appearMs: number }): "green" | "red" | "no_checks" | "pending" {
  if (checks.some((check) => check.state === "fail")) return "red";
  if (checks.length === 0) return o.elapsedMs >= o.appearMs ? "no_checks" : "pending";
  if (checks.some((check) => check.state === "pending")) return "pending";
  return "green";
}
