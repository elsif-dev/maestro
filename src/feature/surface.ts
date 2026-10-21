import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve, relative } from "node:path";
import { findMainCheckout } from "../config/checkout.ts";
import { loadConfig } from "../config/load.ts";
import { UsageError, type Ctx } from "../dispatch/launch.ts";
import { shQuote } from "../mux/herdr.ts";
import { approve } from "./approve.ts";
import { checkPath, type Finding } from "./check.ts";
import { docType, parseDoc } from "./doc.ts";
import { FeatureError, currentRef, isIssueRef, resolveRef, type FeatureRef } from "./ref.ts";
import { scaffold } from "./scaffold.ts";
import { deriveStage } from "./stage.ts";
import { readSignoff, rebuildSignoff, renderSignoff, scenarios, setVerdict, signoffHeading } from "./signoff.ts";
import { mirrorFor, requireTracker, resolveIssueRef, trackerFor } from "./tracker.ts";

function git(cwd: string, env: Record<string, string>, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

export function featureRoot(cwd: string, env: Record<string, string>): { root: string; branch: string; base: string } {
  const root = git(cwd, env, "rev-parse", "--show-toplevel");
  const branch = git(root, env, "symbolic-ref", "--short", "-q", "HEAD") || git(root, env, "rev-parse", "HEAD");
  const main = findMainCheckout(root);
  const mainHead = git(main, env, "rev-parse", "HEAD");
  const base = root === main ? mainHead : git(root, env, "merge-base", "HEAD", mainHead);
  return { root, branch, base };
}

async function resolveAnyRef(root: string, env: Record<string, string>, ref: string): Promise<FeatureRef> {
  if (isIssueRef(ref)) return resolveIssueRef(requireTracker(loadConfig(root), { env }), root, ref);
  return resolveRef(root, ref);
}

export async function refFor(cwd: string, env: Record<string, string>, ref?: string, today?: string): Promise<FeatureRef> {
  const info = featureRoot(cwd, env);
  if (ref) {
    if (info.branch === `prd/${ref}` && today) return currentRef(info.root, info.branch, today)!;
    return resolveAnyRef(info.root, env, ref);
  }
  const found = currentRef(info.root, info.branch, today);
  if (!found) throw new FeatureError("not_found", "not in a PRD or feature worktree; pass REF");
  return found;
}

export async function featureResolve(cwd: string, env: Record<string, string>, ref: string) {
  return refFor(cwd, env, ref);
}
export async function featureStage(cwd: string, env: Record<string, string>, ref?: string, today?: string) {
  const info = featureRoot(cwd, env); return deriveStage(info.root, await refFor(cwd, env, ref, today), info.base, env);
}
export async function featureCheck(cwd: string, env: Record<string, string>, target: string, roles: string[]): Promise<{ findings: Finding[] }> {
  const info = featureRoot(cwd, env);
  const path = resolve(info.root, target);
  if (existsSync(path)) return { findings: checkPath(info.root, relative(info.root, path), roles) };
  const ref = await refFor(info.root, env, target);
  const paths = ref.kind === "prd" ? [ref.prdPath, ref.prdPath.replace(/\.md$/, ".notes.md")] : ["architecture.md", "ux.md", "qa-plan.md", "plan.md", "signoff.md"].map((name) => join(ref.folder!, name));
  const findings: Finding[] = [];
  for (const path of paths) if (existsSync(join(info.root, path))) findings.push(...checkPath(info.root, path, roles));
  return { findings };
}
export async function featureNew(cwd: string, env: Record<string, string>, type: string, ref: string | undefined, today: string) {
  const allowed = ["prd", "notes", "architecture", "ux", "qa-plan", "plan", "signoff"] as const;
  if (!allowed.includes(type as typeof allowed[number])) throw new UsageError(`unknown feature doc type ${type}`);
  return { path: scaffold(featureRoot(cwd, env).root, type as typeof allowed[number], await refFor(cwd, env, ref, today), today, undefined, env) };
}
export async function featureApprove(cwd: string, env: Record<string, string>, path: string, roles: string[]) {
  const info = featureRoot(cwd, env); const target = resolve(info.root, path); const rel = relative(info.root, target);
  const type = docType(rel);
  if (!type) throw new FeatureError("findings", `${rel} is not a workflow doc`);
  const ref = await refFor(info.root, env, findRefForPath(info.root, rel));
  let mirror: ReturnType<typeof mirrorFor>;
  try { mirror = ref.issue ? mirrorFor(trackerFor(loadConfig(info.root), { env })) : undefined; }
  catch (error) { mirror = async () => { throw error; }; }
  return approve({ root: info.root, path: rel, ref, roles, env, mirror });
}
function findRefForPath(root: string, path: string): string {
  const feature = path.match(/(?:^|[\\/])features[\\/]([^\\/]+)[\\/]([FT]\d+)-[^\\/]+[\\/]/i);
  if (feature) return `${feature[1]} ${feature[2]}`;
  if (path.includes("/prd/")) {
    const match = path.match(/\d{4}-\d{2}-\d{2}-(.+?)(?:\.notes)?\.md$/);
    if (match) return match[1]!;
  }
  throw new FeatureError("not_found", `cannot resolve feature for ${path}`);
}
export async function featureSignoff(cwd: string, env: Record<string, string>, ref?: string, sets: string[] = [], by: "qa" | "user" = "qa", note?: string) {
  const info = featureRoot(cwd, env), feature = await refFor(cwd, env, ref), folder = feature.folder;
  if (!folder) throw new FeatureError("gate", "signoff requires a feature ref");
  const qaPath = join(info.root, folder, "qa-plan.md"), path = join(info.root, folder, "signoff.md");
  if (!existsSync(qaPath)) throw new FeatureError("not_found", `missing ${folder}/qa-plan.md`);
  const plan = parseDoc(join(folder, "qa-plan.md"), readFileSync(qaPath, "utf8"));
  let rows = rebuildSignoff(scenarios(plan), existsSync(path) ? readSignoff(readFileSync(path, "utf8")) : []);
  for (const item of sets) {
    const match = item.match(/^(S\d+)=(.+)$/);
    if (!match) throw new UsageError(`bad --set ${item}; use S<n>=<verdict>`);
    rows = setVerdict(rows, match[1]!, by, match[2]!, note);
  }
  const { title, headerLine } = signoffHeading(feature);
  const text = renderSignoff(title, headerLine, rows);
  writeFileSync(path, text);
  return { path: relative(info.root, path), rows };
}

export async function featureSignoffSheet(cwd: string, env: Record<string, string>, ref?: string): Promise<string> {
  const info = featureRoot(cwd, env), feature = await refFor(cwd, env, ref);
  if (!feature.folder) throw new FeatureError("gate", "signoff requires a feature ref");
  const qaPath = join(info.root, feature.folder, "qa-plan.md");
  if (!existsSync(qaPath)) throw new FeatureError("not_found", `missing ${feature.folder}/qa-plan.md`);
  const plan = parseDoc(join(feature.folder, "qa-plan.md"), readFileSync(qaPath, "utf8"));
  const signoffPath = join(info.root, feature.folder, "signoff.md");
  const verdicts = new Map((existsSync(signoffPath) ? readSignoff(readFileSync(signoffPath, "utf8")) : []).map(row => [row.id, row.qa]));
  const lines = [`Sign-off: ${feature.id} ${feature.title}`];
  for (const row of scenarios(plan).filter(row => row.userFacing)) {
    lines.push(`${row.id}  ${row.scenario}`, `  source: ${row.source}  QA: ${verdicts.get(row.id) ?? "Unverified"}`);
  }
  lines.push("Answer in the controller session.");
  return lines.join("\n");
}

export async function featureSignoffOpen(ctx: Ctx, opts: { cwd: string; ref?: string }): Promise<{ opened: boolean; sheet: string; command: string }> {
  const info = featureRoot(opts.cwd, ctx.env), feature = await refFor(opts.cwd, ctx.env, opts.ref);
  const sheet = await featureSignoffSheet(info.root, ctx.env, opts.ref);
  const command = `${ctx.self.map(shQuote).join(" ")} feature signoff-sheet ${shQuote(feature.id!)}; exec "\${SHELL:-sh}"`;
  const raw = ctx.store.muxState.get("worktree", info.root);
  let workspace: unknown;
  if (raw) {
    try {
      const saved = JSON.parse(raw) as { mux?: string; ref?: unknown };
      if (saved?.mux === ctx.mux.name && saved.ref != null) workspace = saved.ref;
    } catch { /* An invalid workspace record uses the fallback. */ }
  }
  if (workspace === undefined || !ctx.mux.openTab) return { opened: false, sheet, command };
  await ctx.mux.openTab({ cwd: info.root, label: `signoff: ${feature.id}`, command, env: ctx.env, workspace });
  return { opened: true, sheet, command };
}
