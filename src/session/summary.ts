import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { costRows, type CostRow } from "../costs/table.ts";
import type { Ctx } from "../dispatch/launch.ts";
import type { FeatureAudit } from "../feature/gate-audit-events.ts";
import type { Activity } from "./activity.ts";
import { renderPlanGateAudits } from "./audit-summary.ts";
import type { SessionOutcome } from "../store/store.ts";
import { formatThroughputSection, type ThroughputReport } from "../lease/throughput.ts";

type CapturedAudit = { path: string; audit?: FeatureAudit };

/** First path-ordered row for each exact feature key. Rows without an audit add nothing. */
function firstPathAudits(rows: readonly CapturedAudit[] | undefined): FeatureAudit[] {
  if (!rows || rows.length === 0) return [];
  const ordered = rows.filter((row): row is CapturedAudit & { audit: FeatureAudit } => row.audit != null);
  ordered.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
  const seen = new Set<string>();
  const selected: FeatureAudit[] = [];
  for (const row of ordered) {
    const key = row.audit.feature_key;
    if (seen.has(key)) continue;
    seen.add(key);
    selected.push(row.audit);
  }
  return selected;
}

type Worktree = { path: string; branch?: string; issue?: string; status?: string; openWork?: string; blockers?: string[] };
type Item = { ref?: string; number?: number; branch?: string; title?: string; worktree?: string };
type SummaryActivity = Partial<Activity> & { issues?: Item[]; bugs?: Item[]; pulls?: Item[] };

export function mapToWorktrees<A extends SummaryActivity>(activity: A, worktrees: Worktree[]): A {
  const mapIssue = (items?: Item[]) => items?.map(item => ({ ...item, worktree: worktrees.find(w => w.issue === (item.ref ?? (item.number === undefined ? undefined : `#${item.number}`)))?.path }));
  return {
    ...activity,
    issues: mapIssue(activity.issues),
    bugs: mapIssue(activity.bugs),
    pulls: activity.pulls?.map(pull => ({ ...pull, worktree: worktrees.find(w => w.branch === pull.branch)?.path })),
  } as A;
}

function outcomeLabel(value: SessionOutcome | undefined, fallback: string): string {
  if (!value) return fallback === "absent" ? "no controller" : fallback;
  if (value.outcome === "idle") return "idle: no status";
  return value.outcome === "safe" && value.status ? `safe: ${value.status.replaceAll("<!--", "&lt;!--").replaceAll("-->", "--&gt;")}` : value.outcome;
}

export function buildSummary(ctx: Ctx, o: { marker: { startedAt: number }; worktrees: Worktree[]; outcomes: Record<string, SessionOutcome>; activity: SummaryActivity; throughput: ThroughputReport; capturedAudits?: readonly CapturedAudit[] }): { date: string; body: string; costs: CostRow[]; activity: SummaryActivity } {
  const since = new Date(o.marker.startedAt).toISOString();
  const costs = costRows(ctx.cfg, ctx.store, { since, by: "tier" });
  const activity = mapToWorktrees(o.activity, o.worktrees);
  const date = new Date(ctx.now()).toISOString().slice(0, 16).replace("T", "-").replace(":", "");
  const throughput = formatThroughputSection(o.throughput);
  const lines = [`# Session summary`, "", `Started: ${since}`, "", throughput, "", "## Costs", "", ...costs.map(row => `- ${row.group} / ${row.model}: ${row.runs} runs, ${row.cost === null ? "unknown cost" : `$${row.cost.toFixed(6)}`}`)];
  lines.push("", "## Worktrees", "");
  for (const worktree of o.worktrees) {
    lines.push(`- ${worktree.path} (${worktree.branch ?? "unknown branch"}): ${outcomeLabel(o.outcomes[worktree.path], worktree.status ?? "unknown")}`);
    if (worktree.openWork) lines.push(`  - Open work: ${worktree.openWork}`);
    for (const blocker of worktree.blockers ?? []) lines.push(`  - Blocker: ${blocker}`);
  }
  const auditLines = renderPlanGateAudits(firstPathAudits(o.capturedAudits));
  if (auditLines.length > 0) lines.push("", ...auditLines);
  for (const [heading, items] of [["Closed issues", activity.issues], ["Filed bugs", activity.bugs], ["Merged PRs", activity.pulls]] as const) {
    if (!items) continue;
    lines.push("", `## ${heading}`, "");
    for (const item of items) lines.push(`- ${item.ref ?? (item.number === undefined ? "" : `#${item.number}`)} ${item.title ?? ""}${item.worktree ? ` (${item.worktree})` : ""}`.trimEnd());
  }
  for (const [section, capped] of Object.entries(activity.truncated ?? {})) if (capped) lines.push(`truncated: ${section}`);
  if (activity.note) lines.push(activity.note);
  if (!activity.issues && !activity.bugs && !activity.note?.includes("tracker not configured")) lines.push("tracker not configured");
  if (!activity.pulls && !activity.note?.includes("PR client not configured")) lines.push("PR client not configured");
  return { date, body: lines.join("\n") + "\n", costs, activity };
}

export function issueDigest(ref: string, sessionId: number, docPath: string, worktrees: Worktree[], outcomes: Record<string, SessionOutcome>, activity: SummaryActivity, wipCommits: ReadonlySet<string>): string {
  const related = worktrees.filter(worktree => worktree.issue === ref);
  const lines = [`Session ${sessionId} wrapup for ${ref}`, "", `Summary: ${docPath}`];
  for (const worktree of related) {
    lines.push(`- Worktree: ${worktree.path} (${worktree.branch ?? "unknown branch"}) — ${outcomeLabel(outcomes[worktree.path], worktree.status ?? "unknown")}`);
    if (wipCommits.has(worktree.path)) lines.push(`  - Kept WIP commit: wip: wrapup ${sessionId}`);
    for (const pull of activity.pulls ?? []) {
      if (pull.branch === worktree.branch) lines.push(`  - Merged PR: #${pull.number}`);
    }
  }
  lines.push("", `<!-- maestro-session:${sessionId} -->`);
  return lines.join("\n");
}

export function writeSummary(ctx: Ctx, summary: { date: string; body: string }, resolvedPath?: string): string {
  const dir = join(ctx.cfg.mainCheckout, ".maestro", "docs", "sessions");
  mkdirSync(dir, { recursive: true });
  if (resolvedPath) { writeFileSync(resolvedPath, summary.body, { flag: "wx" }); return resolvedPath; }
  for (let suffix = 1; ; suffix++) {
    const path = join(dir, `${summary.date}${suffix === 1 ? "" : `-${suffix}`}.md`);
    try { writeFileSync(path, summary.body, { flag: "wx" }); return path; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
}
