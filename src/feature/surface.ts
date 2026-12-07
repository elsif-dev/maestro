import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve, relative, sep } from "node:path";
import { findMainCheckout } from "../config/checkout.ts";
import { loadConfig, observeAutoApproveLoad } from "../config/load.ts";
import { QUEUE_CHILD_TAG, UsageError, type Ctx } from "../dispatch/launch.ts";
import { shQuote } from "../mux/herdr.ts";
import { approve } from "./approve.ts";
import { featureAudit } from "./audit.ts";
import { checkPath, type Finding } from "./check.ts";
import { docType, parseDoc } from "./doc.ts";
import { FeatureError, currentRef, isIssueRef, resolveRef, type FeatureRef } from "./ref.ts";
import { scaffold } from "./scaffold.ts";
import { deriveStage } from "./stage.ts";
import { assertAccounts, branchSignoffPath, featureCredentialsKey, readCredentials, readReadiness, readinessProblems, readReadinessState, readSignoff, readinessFor, rebuildSignoff, renderSignoff, scenarios, setVerdict, signoffHeading, signoffKey, type Readiness } from "./signoff.ts";
import { expandEnvFile } from "../serve/expand.ts";
import { mirrorFor, requireTracker, resolveIssueRef, trackerFor } from "./tracker.ts";
import { InboxError, resolveToken } from "../inbox/tokens.ts";
import { openStore } from "../store/sqlite.ts";
import { classifyUxPath, gateEventsFromStore, gateReaderFromStore, startUx, type UxGateEvents } from "./ux-gate.ts";
import type { GateEventsReader } from "./stage.ts";
import { dispatch } from "../dispatch/launch.ts";
import { stepFeatureGate, recordHumanVerdict, recordGateStart, isFeatureStageDoc } from "./gate.ts";
import { revisionHash } from "./gate-doc.ts";
import { classifyPreOptIn, type PreOptInClassification } from "./opt-in.ts";
import { GateError } from "./gate-error.ts";

function git(cwd: string, env: Record<string, string>, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

export function featureRoot(cwd: string, env: Record<string, string>): { root: string; branch: string; base: string; detached: boolean } {
  const root = git(cwd, env, "rev-parse", "--show-toplevel");
  let branch: string;
  let detached = false;
  try { branch = git(root, env, "symbolic-ref", "--short", "-q", "HEAD"); }
  catch { branch = git(root, env, "rev-parse", "HEAD"); detached = true; }
  const main = findMainCheckout(root);
  const mainHead = git(main, env, "rev-parse", "HEAD");
  const base = root === main ? mainHead : git(root, env, "merge-base", "HEAD", mainHead);
  return { root, branch, base, detached };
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
export async function featureStage(cwd: string, env: Record<string, string>, ref?: string, today?: string, reader?: GateEventsReader) {
  const info = featureRoot(cwd, env);
  const feature = await refFor(cwd, env, ref, today);
  if (reader || feature.kind !== 'feature' || !feature.folder || feature.id?.toUpperCase().startsWith('T'))
    return deriveStage(info.root, feature, info.base, env, reader);
  const storePath = join(findMainCheckout(info.root), '.maestro', 'maestro.db');
  if (!existsSync(storePath))
    return deriveStage(info.root, feature, info.base, env);
  const store = openStore(storePath);
  try {
    const report = deriveStage(info.root, feature, info.base, env, gateReaderFromStore(store));
    const audit = featureAudit(store, feature);
    return audit ? { ...report, audit } : report;
  }
  finally { store.close(); }
}
export async function featureUxStart(cwd: string, env: Record<string, string>, ref?: string, today?: string,
  events?: UxGateEvents, now: () => number = Date.now) {
  const feature = await refFor(cwd, env, ref, today);
  if (feature.kind !== 'feature' || !feature.folder) throw new FeatureError('not_found', 'UX start requires a feature ref');
  const root = featureRoot(cwd, env).root;
  if (!existsSync(join(root, feature.folder))) throw new FeatureError('not_found', `missing feature folder ${feature.folder}`);
  const docPath = join(feature.folder, 'ux.md').replaceAll('\\', '/');
  const unavailable = (message: string) => ({
    result: { error: 'store_unavailable' as const, stage: 'ux' as const, started: false },
    stderr: `maestro: feature UX start unavailable: ${message}`,
  });
  const blocked = (reason: string) => ({
    result: { error: 'ux_mockups_unavailable' as const, stage: 'ux' as const, started: false, reason },
    stderr: `maestro: feature UX start blocked: ${reason}`,
  });
  const proseResult = () => ({ feature, stage: 'ux' as const, path: 'prose' as const, created: false });
  const renderedResult = (started: { created: boolean; startedAt: number }) => ({
    feature, stage: 'ux' as const, path: 'rendered' as const,
    created: started.created, startedAt: new Date(started.startedAt).toISOString(),
  });
  const classifyAndStart = (port: UxGateEvents) => {
    let readerFailed = false;
    const reader: Pick<UxGateEvents, 'forGate'> = {
      forGate: (key, stage, path) => {
        try { return port.forGate(key, stage, path); }
        catch (error) { readerFailed = true; throw error; }
      },
    };
    let classified: ReturnType<typeof classifyUxPath>;
    try { classified = classifyUxPath({ root, ref: feature, docPath, reader }); }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return readerFailed ? unavailable(message) : blocked(message);
    }
    if (classified.path === 'prose') return proseResult();
    const started = startUx({ events: port, featureKey: feature.key, docPath, now });
    return 'result' in started ? started : renderedResult(started);
  };
  if (events) return classifyAndStart(events);
  let store: ReturnType<typeof openStore> | undefined;
  try {
    store = openStore(join(findMainCheckout(root), '.maestro', 'maestro.db'));
    const availableEvents = gateEventsFromStore(store);
    if (!availableEvents) return unavailable('UX gate event store is unavailable');
    return classifyAndStart(availableEvents);
  } catch (error) {
    return unavailable(error instanceof Error ? error.message : String(error));
  } finally { store?.close(); }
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
export async function featureApprove(cwd: string, env: Record<string, string>, path: string, roles: string[], events?: UxGateEvents, now: () => number = Date.now) {
  const info = featureRoot(cwd, env); const target = resolve(info.root, path); const rel = relative(info.root, target);
  const type = docType(rel);
  if (!type) throw new FeatureError("findings", `${rel} is not a workflow doc`);
  const ref = await refFor(info.root, env, findRefForPath(info.root, rel));
  let mirror: ReturnType<typeof mirrorFor>;
  try { mirror = ref.issue ? mirrorFor(trackerFor(loadConfig(info.root), { env })) : undefined; }
  catch (error) { mirror = async () => { throw error; }; }
  let config: ReturnType<typeof loadConfig> | undefined;
  try { config = loadConfig(info.root); }
  catch (error) {
    if (existsSync(join(info.root, ".maestro", "config.yml"))) throw error;
  }
  const listed = (type === "architecture" ? "hld" : type) as string;
  const gated = config?.workflow.auto_approve.includes(listed as never) ?? false;
  const ux = type === 'ux' && ref.kind === 'feature' && !!ref.folder && !ref.id?.toUpperCase().startsWith('T');
  if (!gated && (!ux || events)) {
    if (listed !== "hld" && listed !== "qa-plan" && listed !== "plan")
      return approve({ root: info.root, path: rel, ref, roles, env, mirror, now, ...(events ? { events } : {}) });
    // Unlisted plan gates had no store dependency before F5: a failed open only skips wait recording.
    let optionalStore: ReturnType<typeof openStore> | undefined;
    try { optionalStore = openStore(join(findMainCheckout(info.root), '.maestro', 'maestro.db')); }
    catch { /* approval proceeds without wait recording */ }
    try {
      return await approve({ root: info.root, path: rel, ref, roles, env, mirror, now,
        ...(events ? { events } : {}),
        ...(optionalStore ? { gateWaitEvents: optionalStore.gateEvents } : {}) });
    } finally { optionalStore?.close(); }
  }
  let store: ReturnType<typeof openStore>;
  try { store = openStore(join(findMainCheckout(info.root), '.maestro', 'maestro.db')); }
  catch (error) {
    if (ux) return { error: 'store_unavailable' as const, stage: 'ux' as const };
    throw error;
  }
  try {
    const approvalEvents = ux ? events ?? gateEventsFromStore(store) : undefined;
    if (ux && !approvalEvents) return { error: 'store_unavailable' as const, stage: 'ux' as const };
    let preOptIn: PreOptInClassification = { kind: "normal" };
    if (gated && config) {
      try {
        observeAutoApproveLoad(config, store, now, env);
        preOptIn = await classifyPreOptIn({ root: info.root, mainCheckout: config.mainCheckout, configSource: config.configSource, featureKey: ref.key,
          stage: listed === "architecture" ? "hld" : listed, path: rel, currentStages: config.workflow.auto_approve,
          roles, events: store.gateEvents, env });
      } catch (error) {
        throw new GateError("pre_opt_in_classification", error instanceof Error ? error.message : String(error), { path: rel });
      }
    }
    return await approve({ root: info.root, path: rel, ref, roles, env, mirror, now,
      ...(approvalEvents ? { events: approvalEvents } : {}),
      ...(gated ? { autoApprove: config!.workflow.auto_approve, gateEvents: store.gateEvents,
        preOptInClassification: () => preOptIn.kind === "pre_opt_in" } : {}) });
  } finally { store.close(); }
}

function safeFeatureDocPath(root: string, path: string): string {
  const target = resolve(root, path), rel = relative(root, target);
  let withinRoot = false;
  try { withinRoot = relative(realpathSync(root), realpathSync(target)) !== ".." && !relative(realpathSync(root), realpathSync(target)).startsWith(`..${sep}`); }
  catch { /* The normal path error below reports missing documents. */ }
  if (!path || rel === ".." || rel.startsWith(`..${sep}`) || !existsSync(target) || !withinRoot)
    throw new FeatureError("findings", `${path} is not a valid repository document path`);
  return rel;
}

/** Shared gate surface used by CLI and MCP adapters. */
export async function featureGate(ctx: Ctx, cwd: string, path: string, authorRunId?: string) {
  const info = featureRoot(cwd, ctx.env);
  const rel = safeFeatureDocPath(info.root, path);
  const ref = await refFor(info.root, ctx.env, findRefForPath(info.root, rel));
  return stepFeatureGate({ root: info.root, path: rel, ref, authorRunId, config: ctx.cfg, store: ctx.store,
    dispatch: async options => {
      const result = await dispatch(ctx, { ...options, worktree: false, detach: true });
      return { run_id: result.run_id };
    }, now: ctx.now, env: ctx.env });
}

/** Record `gate_start` for a plan-gate document without a listing check, claim, or critic dispatch. */
export async function featureGateAsk(ctx: { store: import("../store/store.ts").Store; env: Record<string, string>; now?: () => number },
  cwd: string, path: string) {
  const type = docType(path);
  const stage = type === "architecture" ? "hld" as const : type === "qa-plan" || type === "plan" ? type : null;
  if (!stage || !type || isAbsolute(path) || path === ".." || path.startsWith(".." + sep))
    throw new GateError("gate_evidence", `${path} is not this feature's hld, qa-plan or plan document.`, { path });
  const info = featureRoot(cwd, ctx.env);
  let rel: string;
  try { rel = safeFeatureDocPath(info.root, path); }
  catch { throw new GateError("gate_evidence", `${path} is not this feature's ${stage} document.`, { path }); }
  let ref: FeatureRef;
  try { ref = await refFor(info.root, ctx.env, findRefForPath(info.root, rel)); }
  catch (error) {
    if (error instanceof FeatureError && error.code === "not_found")
      throw new GateError("gate_evidence", `${path} is not this feature's ${stage} document.`, { path: rel });
    throw error;
  }
  if (!isFeatureStageDoc(ref, rel, type))
    throw new GateError("gate_evidence", `${path} is not this feature's ${stage} document.`, { path: rel });
  return recordGateStart({ root: info.root, env: ctx.env, ref, path: rel, store: ctx.store, now: ctx.now ?? Date.now });
}

/** Record an explicit human decision; caller text never classifies a pre-opt-in ask. */
export async function featureGateVerdict(ctx: { store: import("../store/store.ts").Store; env: Record<string, string>; now?: () => number },
  cwd: string, path: string, verdict: "approve" | "changes-requested", reason: string) {
  const root = git(cwd, ctx.env, "rev-parse", "--show-toplevel");
  const rel = safeFeatureDocPath(root, path);
  const ref = await refFor(root, ctx.env, findRefForPath(root, rel));
  const type = docType(rel);
  const listedStage = type === "architecture" ? "hld" : type;
  let classification: PreOptInClassification = { kind: "normal" };
  const config = loadConfig(root, ctx.env);
  try {
    if (listedStage && config.workflow.auto_approve.includes(listedStage as never)) {
      observeAutoApproveLoad(config, ctx.store, ctx.now ?? Date.now, ctx.env);
      classification = await classifyPreOptIn({ root, mainCheckout: config.mainCheckout, configSource: config.configSource, featureKey: ref.key, stage: listedStage,
        path: rel, currentStages: config.workflow.auto_approve, roles: Object.keys(config.roles), events: ctx.store.gateEvents, env: ctx.env });
    }
  } catch (error) {
    throw new GateError("pre_opt_in_classification", error instanceof Error ? error.message : String(error), { path: rel });
  }
  const event = recordHumanVerdict({ root, path: rel, ref, store: ctx.store, now: ctx.now ?? Date.now, verdict, reason,
    preOptInClassification: classification });
  const verdictData = event.data && typeof event.data === "object" ? event.data as Record<string, unknown> : {};
  return { feature_key: ref.key, stage: event.stage, path: rel, revision_hash: revisionHash(readFileSync(resolve(root, rel), "utf8"), rel),
    action: "human_verdict" as const, verdict,
    ...verdictData, source: typeof verdictData.source === "string" ? verdictData.source : "human_path" };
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
async function signoffContext(cwd: string, env: Record<string, string>, ref?: string) {
  const info = featureRoot(cwd, env);
  if (!ref && info.detached) throw new FeatureError("gate", "detached HEAD: check out the branch or pass REF");
  let feature: FeatureRef | undefined;
  try { feature = await refFor(cwd, env, ref); }
  catch (error) { if (ref || !(error instanceof FeatureError) || error.code !== "not_found") throw error; }
  if (!feature?.folder) {
    const path = branchSignoffPath(info.root, info.branch);
    if (!existsSync(path)) throw new FeatureError("gate", `no sign-off doc: ${relative(info.root, path)}`);
    const text = readFileSync(path, "utf8");
    return { info, path, text, plan: parseDoc(path, text), rows: readSignoff(text), key: signoffKey(info.branch), credentialsKey: signoffKey(info.branch), legacyKey: undefined,
      title: `# Sign-off: ${info.branch}`, headerLine: `**Feature:** ${info.branch}`, branch: true, source: relative(info.root, path) };
  }
  const qaPath = join(info.root, feature.folder, "qa-plan.md"), path = join(info.root, feature.folder, "signoff.md");
  if (!existsSync(qaPath)) throw new FeatureError("not_found", `missing ${feature.folder}/qa-plan.md`);
  const plan = parseDoc(qaPath, readFileSync(qaPath, "utf8"));
  const text = existsSync(path) ? readFileSync(path, "utf8") : "";
  const heading = signoffHeading(feature);
  return { info, path, text, plan, rows: rebuildSignoff(scenarios(plan), readSignoff(text)), key: feature.id!, credentialsKey: featureCredentialsKey(feature), legacyKey: feature.id!,
    title: heading.title, headerLine: heading.headerLine, branch: false, source: `the Scenarios table of ${relative(info.root, qaPath)}` };
}

/**
 * Whether `token` belongs to a run the merge queue dispatched, which only reports results and
 * must never record sign-off verdicts (#159). A plain `test: true` run may sign off: its host test
 * output is context, not a narrower task (#176). An unreadable store (a worker sandbox that
 * cannot open it) or an unknown token is not a queue run, so ordinary QA keeps its CLI fallback.
 */
function isQueueChildRun(cwd: string, token: string): boolean {
  let store: ReturnType<typeof openStore>;
  try { store = openStore(join(findMainCheckout(cwd), ".maestro", "maestro.db")); } catch { return false; }
  try {
    return store.getRun(resolveToken(store, token).runId)?.tags[QUEUE_CHILD_TAG] !== undefined;
  } catch (error) {
    if (error instanceof InboxError) return false;
    throw error;
  } finally { store.close(); }
}

export async function featureSignoff(cwd: string, env: Record<string, string>, ref?: string, sets: string[] = [], by: "qa" | "user" = "qa", note?: string, readiness?: Readiness) {
  if (env.MAESTRO_RUN_TOKEN && isQueueChildRun(cwd, env.MAESTRO_RUN_TOKEN)) {
    throw new UsageError("a merge-queue run cannot record sign-off verdicts");
  }
  const context = await signoffContext(cwd, env, ref);
  const { info, path, plan } = context;
  let rows = context.rows;
  const state = readReadinessState(context.text);
  if (readiness !== undefined) {
    if (by !== "qa") throw new UsageError("only --by qa may set readiness");
    if (readiness !== "Verified" && readiness !== "Unverified") throw new UsageError("readiness must be Verified or Unverified");
    if (readiness === "Verified") {
      const readinessPlan = readReadiness(plan);
      const problems = readinessProblems(readinessPlan, rows);
      if (problems.length) throw new FeatureError("gate", `sign-off readiness is incomplete: ${problems[0]!.message}`);
      assertAccounts(info.root, context.credentialsKey, readinessPlan, rows, context.legacyKey);
    }
    state.readiness = readiness;
    if (note !== undefined) state.readinessNote = note;
  }
  if (by === "user" && rows.some(row => row.userFacing) && state.readiness !== "Verified") throw new FeatureError("gate", "sign-off readiness is not verified; run setup and have qa record --readiness Verified");
  for (const item of sets) {
    const match = item.match(/^(S\d+)=(.+)$/);
    if (!match) throw new UsageError(`bad --set ${item}; use S<n>=<verdict>`);
    rows = setVerdict(rows, match[1]!, by, match[2]!, note, context.source);
  }
  const readinessIndex = context.text.indexOf("## Sign-off readiness");
  const readinessSection = context.branch && readinessIndex >= 0 ? context.text.slice(readinessIndex) : "";
  const text = renderSignoff(context.title, context.headerLine, rows, state, readinessSection);
  writeFileSync(path, text);
  return { path: relative(info.root, path), rows };
}

export async function featureReadiness(cwd: string, env: Record<string, string>, ref?: string) {
  const context = await signoffContext(cwd, env, ref);
  return { root: context.info.root, plan: context.plan, rows: context.rows };
}

export async function featureSignoffSheet(cwd: string, env: Record<string, string>, ref?: string): Promise<string> {
  const context = await signoffContext(cwd, env, ref);
  const { info, plan } = context;
  const verdicts = new Map(context.rows.map(row => [row.id, row.qa]));
  const readiness = readReadiness(plan);
  const accounts = readCredentials(info.root, context.credentialsKey, context.legacyKey).accounts;
  const lines = [context.title.replace(/^# /, "")];
  if (readiness.setupCommand) lines.push(`Setup command: ${readiness.setupCommand}`);
  for (const row of context.rows.filter(row => row.userFacing)) {
    const source = context.branch ? "branch" : scenarios(plan).find(s => s.id === row.id)?.source ?? "";
    lines.push(`${row.id}  ${row.scenario}`, `  source: ${source}  QA: ${verdicts.get(row.id) ?? "Unverified"}`);
    const entry = readinessFor(readiness, row.id);
    const login = entry?.login ?? "";
    const account = login.startsWith("account:") ? accounts[login.slice(8)] : undefined;
    lines.push(`  URL: ${entry ? expandEnvFile(entry.url, info.root) : "MISSING: run setup"}`,
      `  Steps: ${entry?.steps ?? "MISSING: run setup"}`,
      `  Login: ${login === "none" ? "no login" : account ? `${account.username} / ${account.password}` : "MISSING: run setup"}`,
      `  Data: ${entry?.data ?? "none"}`);
  }
  lines.push("Answer in the controller session.");
  return lines.join("\n");
}

export async function featureSignoffOpen(ctx: Ctx, opts: { cwd: string; ref?: string }): Promise<{ opened: boolean; sheet: string; command: string }> {
  const context = await signoffContext(opts.cwd, ctx.env, opts.ref);
  const { info } = context;
  if (context.rows.some(row => row.userFacing) && readReadinessState(context.text).readiness !== "Verified") throw new FeatureError("gate", "sign-off readiness is not verified; run setup and have qa record --readiness Verified");
  const sheet = await featureSignoffSheet(info.root, ctx.env, opts.ref);
  const command = `${ctx.self.map(shQuote).join(" ")} feature signoff-sheet ${context.branch ? "" : shQuote(context.key)}; exec "\${SHELL:-sh}"`;
  const raw = ctx.store.muxState.get("worktree", info.root);
  let workspace: unknown;
  if (raw) {
    try {
      const saved = JSON.parse(raw) as { mux?: string; ref?: unknown };
      if (saved?.mux === ctx.mux.name && saved.ref != null) workspace = saved.ref;
    } catch { /* An invalid workspace record uses the fallback. */ }
  }
  if (workspace === undefined || !ctx.mux.openTab) return { opened: false, sheet, command };
  await ctx.mux.openTab({ cwd: info.root, label: `signoff: ${context.key}`, command, env: ctx.env, workspace });
  return { opened: true, sheet, command };
}
