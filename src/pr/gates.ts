import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, matchesGlob, relative } from "node:path";
import type { Config } from "../config/schema.ts";
import { parseDoc } from "../feature/doc.ts";
import type { FeatureRef } from "../feature/ref.ts";
import { branchSignoffPath, readReadiness, readinessProblems, readReadinessState, scenarios, readSignoff } from "../feature/signoff.ts";
import { deriveStage } from "../feature/stage.ts";
import { gateReaderFromStore } from "../feature/ux-gate.ts";
import type { Store, Run, Attempt } from "../store/store.ts";
import type { IssueTracker as Tracker } from "../tracker/tracker.ts";
import { judge } from "./checks.ts";
import { prClient } from "./github-pr.ts";

export type GateName = "pr-open" | "mergeable" | "checks" | "review-threads" | "blocking-issues" | "docs-approved" | "qa" | "reviewer" | "signoff" | "merge";
export type Gate = { name: GateName; ok: boolean; detail: string; error?: { op: "read" | "merge"; detail: string } };
export type Kind = "user-facing" | "backend" | "mixed";
export type GateDeps = {
  client: Pick<ReturnType<typeof prClient>, "get" | "checks" | "reviewThreads">;
  store: Store; env: Record<string, string>; cfg: Config;
  tracker: Tracker | null;
  feature: { root: string; ref: FeatureRef; base: string } | null;
  /** Issues whose open blockers fail the blocking-issues gate. */
  issueRefs: string[];
  changedPaths: string[];
};

const pass = (detail: string): Pick<Gate, "ok" | "detail"> => ({ ok: true, detail });
const fail = (detail: string): Pick<Gate, "ok" | "detail"> => ({ ok: false, detail });
const na = () => pass("n/a: no feature docs");
const short = (sha: string) => sha.slice(0, 7);
const firstLine = (error: unknown) => (error instanceof Error ? error.message : String(error)).split(/\r?\n/, 1)[0] ?? "error";
const matches = (path: string, globs: string[]) => globs.some(glob => matchesGlob(path, glob));

export function classify(d: Pick<GateDeps, "feature" | "cfg" | "changedPaths">): Kind {
  const feature = d.feature;
  if (!feature) return matchesAny(d.changedPaths, d.cfg.pr.user_facing_paths) ? "user-facing" : "backend";
  const folder = feature.ref.folder;
  if (!folder) return "backend";
  const architecturePath = join(feature.root, folder, "architecture.md");
  const qaPath = join(feature.root, folder, "qa-plan.md");
  const visible = existsSync(architecturePath) && /^yes\b/i.test(parseDoc(architecturePath, readFileSync(architecturePath, "utf8")).fields["user-visible"]?.value ?? "");
  const scenarioVisible = existsSync(qaPath) && scenarios(parseDoc(qaPath, readFileSync(qaPath, "utf8"))).some(s => s.userFacing);
  if (!visible && !scenarioVisible) return "backend";
  const outside = d.changedPaths.some(path => path !== folder && !path.startsWith(`${folder}/`) && !matches(path, d.cfg.docs_paths));
  return outside ? "mixed" : "user-facing";
}

function matchesAny(paths: string[], globs: string[]): boolean { return paths.some(path => matches(path, globs)); }

export function reviewerVerdict(result: unknown): boolean {
  if (typeof result !== "string") return false;
  let verdict: string | null = null;
  for (const line of result.split(/\r?\n/)) {
    const match = /^[\W_]*verdict:\s*[\W_]*(approve|changes)(?=$|[\W_])/i.exec(line);
    if (!match) continue;
    const rest = line.slice(match[0].length).replace(/^[\s*_]+|[\s*_.!]+$/g, "");
    verdict = match[1]!.toLowerCase() === "approve" && rest === "" ? "approve" : "changes";
  }
  return verdict === "approve";
}

function reviewed(d: GateDeps, worktree: string, tree: string): Pick<Gate, "ok" | "detail"> {
  const attempts: { run: Run; attempt: Attempt }[] = [];
  for (const run of d.store.listRuns({})) {
    if (run.role !== "reviewer" || run.concluded_at === undefined) continue;
    const rel = relative(worktree, run.cwd);
    if (rel.startsWith("..") || isAbsolute(rel)) continue;
    for (const attempt of d.store.attempts(run.id)) if (attempt.ended_at !== undefined) attempts.push({ run, attempt });
  }
  if (!attempts.length) return fail("no reviewer run in this worktree");
  const { run, attempt } = attempts.sort((a, b) => b.attempt.ended_at! - a.attempt.ended_at!)[0]!;
  if (!attempt.tree) return fail("no reviewed tree recorded");
  if (attempt.tree !== tree) return fail(`reviewer approved tree ${short(attempt.tree)}, head tree is ${short(tree)}`);
  const result = (run.report as { result?: unknown } | undefined)?.result;
  return reviewerVerdict(result) ? pass("reviewer approved this tree") : fail("reviewer verdict is not approve");
}

export async function evaluateGates(d: GateDeps, o: { worktree: string; pr: number; localHead: string }): Promise<{ kind: Kind; head: string; tree: string; gates: Gate[] }> {
  let branch: string | null = null;
  try { branch = execFileSync("git", ["-C", o.worktree, "symbolic-ref", "--short", "HEAD"], { encoding: "utf8", env: d.env, stdio: ["ignore", "pipe", "pipe"] }).trim(); }
  catch { /* A detached HEAD has no branch sign-off document. */ }
  const branchPath = branch ? branchSignoffPath(o.worktree, branch) : null;
  let kind = classify(d);
  if (!d.feature && kind === "backend" && branchPath && existsSync(branchPath)) {
    // An unreadable doc still counts as user-facing so the signoff gate runs and reports why (#200).
    let userFacing = true;
    try { userFacing = readSignoff(readFileSync(branchPath, "utf8")).some(row => row.userFacing); } catch { /* reported by the signoff gate */ }
    if (userFacing) kind = "user-facing";
  }
  const gates: Gate[] = [];
  const add = async (name: GateName, body: () => Pick<Gate, "ok" | "detail" | "error"> | Promise<Pick<Gate, "ok" | "detail" | "error">>) => {
    try { gates.push({ name, ...await body() }); }
    catch (error) { gates.push({ name, ...fail(firstLine(error)) }); }
  };
  let pull: Awaited<ReturnType<GateDeps["client"]["get"]>> | undefined;
  let pullError: unknown;
  try { pull = await d.client.get(o.pr); } catch (error) { pullError = error; }
  const head = pull?.head ?? "";
  let tree = "";
  let treeError: unknown;
  try { tree = execFileSync("git", ["-C", o.worktree, "rev-parse", `${head}^{tree}`], { encoding: "utf8", env: d.env, stdio: ["ignore", "pipe", "pipe"] }).trim(); }
  catch (error) { treeError = error; }
  await add("pr-open", () => {
    if (pullError) return { ...fail(firstLine(pullError)), error: { op: "read" as const, detail: firstLine(pullError) } };
    if (!pull) return fail("PR not found");
    if (pull.state !== "open") return fail("PR is closed");
    if (pull.draft) return fail("PR is a draft");
    if (pull.head !== o.localHead) return fail(`local HEAD ${short(o.localHead)} is not PR head ${short(pull.head)}`);
    return pass("PR is open at local HEAD");
  });
  await add("mergeable", () => {
    if (pullError) throw pullError;
    if (!pull) return fail("PR not found");
    if (pull.mergeable !== true || ["dirty", "blocked"].includes(pull.mergeableState)) return fail(`PR is not mergeable (${pull.mergeableState})`);
    return pass("PR is mergeable");
  });
  await add("checks", async () => {
    if (pullError) throw pullError;
    const checks = await d.client.checks(head);
    const verdict = judge(checks, { elapsedMs: Infinity, appearMs: 0 });
    if (verdict === "green" || verdict === "no_checks") return pass(verdict);
    const names = checks.filter(c => c.state === (verdict === "red" ? "fail" : "pending")).map(c => c.name).join(", ");
    return fail(verdict === "pending" ? `checks pending: ${names}` : `checks failed: ${names}`);
  });
  await add("review-threads", async () => {
    if (pullError) throw pullError;
    const count = (await d.client.reviewThreads(o.pr)).filter(t => !t.resolved).length;
    return count ? fail(`${count} unresolved review thread${count === 1 ? "" : "s"}`) : pass("all review threads resolved");
  });
  await add("blocking-issues", async () => {
    if (!d.issueRefs.length || !d.tracker?.relations) return pass("no linked issue");
    for (const ref of d.issueRefs) {
      const relations = await d.tracker.relations(ref);
      const blocker = relations.blockedBy.find(ticket => ticket.state === "open");
      if (blocker) return fail(`${blocker.ref} blocks ${ref} and is open`);
    }
    return pass("no open blockers");
  });
  await add("docs-approved", () => {
    if (!d.feature) return na();
    const stage = deriveStage(d.feature.root, d.feature.ref, d.feature.base, d.env, gateReaderFromStore(d.store));
    return stage.stage === "finish" ? pass("feature docs approved") : fail(stage.reason);
  });
  await add("qa", () => {
    if (!d.feature?.ref.folder) return na();
    const path = join(d.feature.root, d.feature.ref.folder, "signoff.md");
    const rows = readSignoff(readFileSync(path, "utf8"));
    const bad = rows.find(row => row.mode === "automated" && row.qa !== "Pass");
    return bad ? fail(`${bad.id} QA is ${bad.qa}`) : pass("automated QA passed");
  });
  await add("reviewer", () => {
    if (treeError) throw treeError;
    return reviewed(d, o.worktree, tree);
  });
  if (kind !== "backend") await add("signoff", () => {
    const path = d.feature?.ref.folder ? join(d.feature.root, d.feature.ref.folder, "signoff.md") : branchPath;
    if (!path) return fail("detached HEAD: no branch sign-off doc");
    if (!existsSync(path)) return fail(d.feature?.ref.folder ? "signoff.md is missing" : `no sign-off doc: ${relative(o.worktree, path)}`);
    const text = readFileSync(path, "utf8");
    const rows = readSignoff(text);
    if (rows.some(row => row.userFacing) && readReadinessState(text).readiness !== "Verified") return fail("readiness is Unverified");
    if (rows.some(row => row.userFacing)) {
      const planPath = d.feature?.ref.folder ? join(d.feature.root, d.feature.ref.folder, "qa-plan.md") : path;
      const problems = readinessProblems(readReadiness(parseDoc(planPath, readFileSync(planPath, "utf8"))), rows);
      if (problems.length) return fail(`readiness is incomplete: ${problems[0]!.message}`);
    }
    const bad = rows.find(row => row.userFacing && row.user !== "Works");
    return bad ? fail(`${bad.id} user verdict is ${bad.user || "Unverified"}`) : pass("user signed off");
  });
  return { kind, head, tree, gates };
}
