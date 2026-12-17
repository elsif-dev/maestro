import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, matchesGlob, relative } from "node:path";
import type { Config } from "../config/schema.ts";
import { parseDoc } from "../feature/doc.ts";
import type { FeatureRef } from "../feature/ref.ts";
import { branchSignoffPath, readReadiness, readinessProblems, readReadinessState, scenarios, readSignoff } from "../feature/signoff.ts";
import { deriveStage } from "../feature/stage.ts";
import { gateReaderFromStore } from "../feature/ux-gate.ts";
import { gitPatchId } from "../queue/merged-diff.ts";
import type { Store, Run, Attempt } from "../store/store.ts";
import type { IssueTracker as Tracker } from "../tracker/tracker.ts";
import { judge } from "./checks.ts";
import { prClient } from "./github-pr.ts";

export type GateName = "pr-open" | "mergeable" | "checks" | "review-threads" | "blocking-issues" | "docs-approved" | "qa" | "reviewer" | "signoff" | "auto_merge" | "merge";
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
  /** Set only by a direct human-initiated `pr_merge --user-requested` call; never read from config or the queue. */
  userRequested?: boolean;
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
  let scenarioVisible = false;
  // An unreadable QA plan counts as user-facing so the signoff gate runs and reports why (#428).
  if (existsSync(qaPath)) try { scenarioVisible = scenarios(parseDoc(qaPath, readFileSync(qaPath, "utf8"))).some(s => s.userFacing); } catch { scenarioVisible = true; }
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

const SANDBOX_STOPWORDS = new Set([
  "the", "a", "an", "on", "in", "to", "due", "of", "because", "hit", "error", "limit",
  "limitation", "here", "still", "tests", "run", "could", "not",
]);

const SANDBOX_PHRASE = /unable to run tests|could not run tests|sandbox|listen eperm|eperm|environment limit/i;

function stripSandboxPhrases(line: string): string {
  return line
    .replace(/unable to run tests/gi, " ")
    .replace(/could not run tests/gi, " ")
    .replace(/sandbox/gi, " ")
    .replace(/listen eperm/gi, " ")
    .replace(/eperm/gi, " ")
    .replace(/environment limit/gi, " ");
}

/** The remainder after stripping sandbox phrases, IPs, host:port tokens, paths, and punctuation. */
function sandboxRemainderWords(line: string): string[] {
  const stripped = stripSandboxPhrases(line)
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, " ")
    .replace(/\b[\w.-]+:\d+\b/g, " ")
    .replace(/\S*[/\\]\S+/g, " ")
    .replace(/[^\w\s]/g, " ");
  return stripped.split(/\s+/).filter(Boolean);
}

/** A sandbox line's remainder has no alphabetic word outside the stopword list. */
function isPureSandboxLine(line: string): boolean {
  return sandboxRemainderWords(line).every(word => !/[a-zA-Z]/.test(word) || SANDBOX_STOPWORDS.has(word.toLowerCase()));
}

export function classifyReviewerResult(result: unknown): "approve" | "inconclusive" | "sandbox" | "changes" {
  if (typeof result !== "string" || !result.trim()) return "inconclusive";
  if (reviewerVerdict(result)) return "approve";

  const lines = result.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const verdictLines = lines.filter(line => /^[\W_]*verdict\s*:/i.test(line));
  const contentLines = lines.filter(line => !/^[\W_]*verdict\s*:/i.test(line));

  // A sandbox phrase mixed with other words on its own line is a finding, not a sandbox miss.
  if (contentLines.some(line => SANDBOX_PHRASE.test(line) && !isPureSandboxLine(line))) return "changes";
  // The verdict line is ignored here: a sandbox-only result stays sandbox even under "verdict: changes".
  if (contentLines.length && contentLines.every(line => SANDBOX_PHRASE.test(line) && isPureSandboxLine(line))) return "sandbox";

  if (!verdictLines.length || verdictLines.every(line => /^[\W_]*verdict\s*:\s*inconclusive\s*$/i.test(line))) {
    return "inconclusive";
  }
  return "changes";
}

function sameDir(a: string, b: string): boolean {
  const real = (path: string) => { try { return realpathSync(path); } catch { return path; } };
  return real(a) === real(b);
}

/** The patch-id of `commit` against its first parent: the change that commit adds on top of its base. */
function ownPatchId(d: GateDeps, worktree: string, commit: string): string | undefined {
  try {
    const rev = (spec: string) => execFileSync("git", ["-C", worktree, "rev-parse", "--verify", spec], { encoding: "utf8", env: d.env, stdio: ["ignore", "pipe", "pipe"] }).trim();
    return gitPatchId(worktree, d.env, rev(`${commit}^1^{tree}`), rev(`${commit}^{tree}`));
  } catch { return undefined; }
}

/**
 * A merge-queue restack moves a batch member onto a new base and keeps its reviewer when the
 * member's own diff is unchanged (#412). The approval carries to the restacked head only when an
 * open batch still holds that reviewer for this PR, recorded this head at this tree, and the
 * reviewed stack commit and the head add the same patch on top of their first parents.
 */
function carriedByRestack(d: GateDeps, worktree: string, pr: number, head: string, tree: string, run: Run, attempt: Attempt): boolean {
  if (!attempt.head || !head) return false;
  const member = d.store.mergeQueue.batches.listOpen().flatMap(batch => batch.members).find(row => {
    if (row.removed_at !== undefined || row.review_run_id !== run.id) return false;
    const entry = d.store.mergeQueue.get(row.entry_id);
    return entry?.pr === pr && sameDir(entry.worktree, worktree);
  });
  if (!member || member.head_sha !== head || member.expected_tree !== tree) return false;
  const reviewedId = ownPatchId(d, worktree, attempt.head);
  return reviewedId !== undefined && reviewedId === ownPatchId(d, worktree, head);
}

function reviewed(d: GateDeps, worktree: string, pr: number, head: string, tree: string): Pick<Gate, "ok" | "detail"> {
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
  const result = (run.report as { result?: unknown } | undefined)?.result;
  if (attempt.tree !== tree) {
    if (reviewerVerdict(result) && carriedByRestack(d, worktree, pr, head, tree, run, attempt)) {
      return pass(`reviewer approved tree ${short(attempt.tree)}; the merge queue restack kept the same member diff`);
    }
    return fail(`reviewer approved tree ${short(attempt.tree)}, head tree is ${short(tree)}`);
  }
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
    return reviewed(d, o.worktree, o.pr, head, tree);
  });
  await add("auto_merge", () => {
    const enabled = d.cfg.featureFlags?.auto_merge;
    return enabled !== false || d.userRequested
      ? pass("auto_merge is enabled")
      : fail("auto_merge is disabled; hand off to a human to merge (a human may run pr merge --user-requested)");
  });
  if (kind !== "backend") await add("signoff", () => {
    const path = d.feature?.ref.folder ? join(d.feature.root, d.feature.ref.folder, "signoff.md") : branchPath;
    if (!path) return fail("detached HEAD: no branch sign-off doc");
    if (!existsSync(path)) return fail(d.feature?.ref.folder ? "signoff.md is missing" : `no sign-off doc: ${relative(o.worktree, path)}`);
    const text = readFileSync(path, "utf8");
    const qaPlanPath = d.feature?.ref.folder ? join(d.feature.root, d.feature.ref.folder, "qa-plan.md") : null;
    if (qaPlanPath && existsSync(qaPlanPath)) scenarios(parseDoc(relative(o.worktree, qaPlanPath), readFileSync(qaPlanPath, "utf8")));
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
