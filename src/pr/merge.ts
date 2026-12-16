import { existsSync } from "node:fs";
import { join } from "node:path";
import { UsageError, type Ctx } from "../dispatch/launch.ts";
import { FeatureError } from "../feature/ref.ts";
import { featureRoot, refFor } from "../feature/surface.ts";
import { trackerFor } from "../tracker/select.ts";
import { git, headOf } from "../worktree/worktree.ts";
import { evaluateGates, type Gate, type GateDeps, type Kind } from "./gates.ts";
import { prClient } from "./github-pr.ts";
import { resolveRepo } from "./repo.ts";
import { readPr, worktreeOf } from "./state.ts";

/** `issues` are the refs the gates judged: the PR's closing refs, else the worktree's (relinked) issue; never the branch name. */
export type MergeResult = { mergeable: boolean; merged: boolean; kind: Kind; pr: number; url: string; head: string; gates: Gate[]; issues: string[]; merge_sha?: string };

const firstLine = (error: unknown) => (error instanceof Error ? error.message : String(error)).split(/\r?\n/, 1)[0] ?? "error";

/** Same-repo issues a PR body closes with a GitHub closing keyword (close/fix/resolve and their forms). */
export function closingRefs(body: string): string[] {
  const refs = [...body.matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+(#\d+)\b/gi)].map(m => m[1]!);
  return [...new Set(refs)];
}

export async function prMerge(ctx: Ctx, o: { cwd: string; dryRun?: boolean; bin?: string; userRequested?: boolean }): Promise<MergeResult> {
  let worktree: string;
  try { worktree = worktreeOf(o.cwd, ctx.env); }
  catch { throw new UsageError("no PR for this worktree; run pr_create first"); }
  const state = readPr(ctx.store, worktree);
  if (!state) throw new UsageError("no PR for this worktree; run pr_create first");

  let kind: Kind = "backend";
  let head = "";
  let gates: Gate[] = [];
  let issues: string[] = [];
  const result = (): MergeResult => ({ mergeable: gates.every(g => g.ok), merged: false, kind, pr: state.number, url: state.url, head, gates, issues });
  try {
    const client = prClient({ repo: resolveRepo(ctx.cfg, worktree, ctx.env), env: ctx.env, bin: o.bin });
    let pull: Awaited<ReturnType<typeof client.get>>;
    try { pull = await client.get(state.number); }
    catch (error) {
      const detail = firstLine(error);
      gates.push({ name: "pr-open", ok: false, detail, error: { op: "read", detail } });
      return result();
    }
    const info = featureRoot(worktree, ctx.env);
    let feature: GateDeps["feature"] = null;
    let featureError: unknown;
    try {
      const ref = await refFor(worktree, ctx.env);
      if (ref.kind === "feature" && ref.folder && existsSync(join(info.root, ref.folder))) feature = { root: info.root, ref, base: info.base };
    } catch (error) {
      if (!(error instanceof FeatureError && error.code === "not_found")) featureError = error;
    }
    const saved = ctx.store.muxState.get("worktree", worktree);
    const issue = saved ? (JSON.parse(saved) as { issue?: string }).issue : undefined;
    // The PR's own closing references win: a split-off task closes a different issue than the worktree was started on.
    const closing = closingRefs(pull.body);
    const issueRefs = closing.length ? closing : issue ? [issue] : [];
    issues = issueRefs;
    let changedPaths: string[] = [];
    let diffError: unknown;
    try { changedPaths = git(worktree, ctx.env, "diff", "--name-only", `${state.base}...HEAD`).split("\n").filter(Boolean); }
    catch (error) { diffError = error; }
    let tracker: GateDeps["tracker"];
    try { tracker = trackerFor(ctx.cfg, { env: ctx.env, bin: o.bin }); }
    catch (error) { tracker = { relations: async () => { throw error; } } as unknown as GateDeps["tracker"]; }
    const deps: GateDeps = { client, store: ctx.store, env: ctx.env, cfg: ctx.cfg, tracker, feature, issueRefs, changedPaths, userRequested: o.userRequested };
    const evaluated = await evaluateGates(deps, { worktree, pr: state.number, localHead: headOf(worktree, ctx.env) });
    ({ kind, head, gates } = evaluated);
    if (featureError !== undefined || diffError !== undefined) gates = gates.map(g => {
      if (g.name === "docs-approved" && featureError !== undefined) return { ...g, ok: false, detail: firstLine(featureError) };
      if (g.name === "pr-open" && diffError !== undefined) return { ...g, ok: false, detail: `cannot diff ${state.base}...HEAD: ${firstLine(diffError)}` };
      return g;
    });
    if (gates.some(g => !g.ok) || o.dryRun) return result();
    try {
      const current = await client.get(state.number);
      if (current.head !== head) {
        gates = gates.map(g => g.name === "pr-open" ? { name: "pr-open", ok: false, detail: "head moved" } : g);
        return result();
      }
    } catch (error) {
      const detail = firstLine(error);
      gates.push({ name: "merge", ok: false, detail, error: { op: "read", detail } });
      return result();
    }
    try {
      const merged = await client.merge(state.number, { sha: head, method: "merge" });
      return { ...result(), merged: true, merge_sha: merged.sha };
    } catch (error) {
      const detail = firstLine(error);
      gates.push({ name: "merge", ok: false, detail, error: { op: "merge", detail } });
      return result();
    }
  } catch (error) {
    gates.push({ name: "pr-open", ok: false, detail: firstLine(error) });
    return result();
  }
}
