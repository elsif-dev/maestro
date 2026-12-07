import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { MERGE_QUEUE_ROLE, type Config, type Role, type Tier } from "../config/schema.ts";
import { mintToken } from "../inbox/tokens.ts";
import { frame, QUEUE_CHILD_NO_ASK } from "../inbox/framing.ts";
import { bindTask, validateTask } from "../tasks/tree.ts";
import type { Multiplexer, MuxName } from "../mux/mux.ts";
import { isBusy } from "../store/sqlite.ts";
import { notifyStarted } from "../mux/agent-notify.ts";
import { muxFor } from "../mux/select.ts";
import { realHostProbe, type HostProbe, type Probe } from "../routing/probe.ts";
import { effectiveThreshold } from "../lease/admission.ts";
import { failureReading, resolveAttemptLoadVerdict } from "./load-finalize.ts";
import type { PortProbe } from "../ports/probe.ts";
import { pick, USAGE_WINDOW_MS } from "../routing/pick.ts";
import { RoutingError } from "../routing/resolve.ts";
import { runtimeFor, workerEnv } from "../runtimes/index.ts";
import { PINNED_ENV } from "../runtimes/env.ts";
import type { CommandSpec, Parsed, QueueGitPaths } from "../runtimes/runtime.ts";
import type { Attempt, Run, Store } from "../store/store.ts";
import { newRunId } from "./ids.ts";
import { completedTestLog, testLogPath, withPrepare } from "./prepare.ts";
import { concludeRun } from "./conclude.ts";
import { buildReport, type Report } from "./report.ts";
import { wait, type WaitResult } from "./wait.ts";
import { finishWorktree, sweepWorktrees } from "../worktree/finish.ts";
import { addWorktree, headOf, removeWorktree, worktreeTree } from "../worktree/worktree.ts";
import type { Worktree } from "../worktree/worktree.ts";
import type { WorktreeState } from "../worktree/state.ts";
import { createBudgetRefresher, type BudgetRefresher } from "../budget/refresh.ts";
import { budgetSourceFor } from "../budget/registry.ts";
import { subscriptions } from "../routing/rotate.ts";
import { checkLease, commandsFor, hasHostPrefix, leaseThenHost } from "../lease/gate.ts";

export const ROUTINE_LEASE_PRIORITY = 0;
export const MERGE_QUEUE_LEASE_PRIORITY = 1;

export { RoutingError };

/** A bad request (exit 2), such as a brief containing NUL. */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

export type Ctx = {
  cfg: Config;
  store: Store;
  mux: Multiplexer;
  probe: Probe;
  ports?: PortProbe;
  now: () => number;
  env: Record<string, string>;
  /** The argv prefix that invokes maestro; the runner is `<self…> _run <run>/<n>`. */
  self: string[];
  spawnWaiter?: (options: { argv: string[]; cwd: string; env: Record<string, string>; detached: true; stderr: number }) => Promise<{ pid: number }>;
  budgetRefresh?: BudgetRefresher;
  hostProbe?: Pick<HostProbe, "load1" | "cores">;
  mcpDaemon?: () => Promise<{ url: string }>;
};

/** Runtimes whose worker MCP config takes an HTTP server with a bearer header (verified per CLI, #299). */
const DAEMON_MCP_RUNTIMES = new Set(["claude", "codex", "grok", "opencode"]);

/** Resolve the shared daemon URL for this attempt's worker MCP; without a daemon, workers use stdio. */
export async function mcpUrlForAttempt(ctx: Ctx, runtime: string): Promise<string | undefined> {
  if (!DAEMON_MCP_RUNTIMES.has(runtime) || !ctx.mcpDaemon) return undefined;
  return (await ctx.mcpDaemon()).url;
}

export function mcpDaemonFailure(error: unknown): string {
  const reason = error instanceof Error ? error.message : String(error);
  return `MCP daemon startup failed: ${reason}. Set MAESTRO_MCP_DAEMON=off to use stdio MCP.`;
}

export function budgetRefresherFor(ctx: Ctx): BudgetRefresher {
  if (ctx.budgetRefresh) return ctx.budgetRefresh;
  return createBudgetRefresher({ store: ctx.store, sources: Object.fromEntries([...subscriptions(ctx.cfg.billing)].map((runtime) => {
    const source = budgetSourceFor(runtime, ctx.cfg.billing);
    return [runtime, (now: number) => source.capture(ctx.store, ctx.env, ctx.cfg.codexHome, now)];
  })) });
}

export type DispatchOpts = {
  role: string;
  tier?: string;
  brief: string;
  label?: string;
  tags?: Record<string, string>;
  setup?: boolean;
  test?: boolean;
  timeoutMin?: number;
  cwd: string;
  controllerCwd?: string;
  detach: boolean;
  /** Overrides ctx.mux for this run's first attempt (and anything it inherits), e.g. the MCP `dispatch` tool's `mux` argument. */
  mux?: MuxName;
  worktree?: boolean;
  task?: string;
  /** Queue role only: this run's owner worktrees, realpath-validated against `<mainCheckout>/.maestro/worktrees/`. */
  queueWorktrees?: string[];
  leasePriority?: number;
  /** Merge-queue worker only: the queue run dispatching this child. Persisted as the trusted `queue_child_of` tag; a caller's own tag of that name is dropped. */
  queueChildOf?: string;
};

/** `run.tags` key the validated queue worktree snapshot is persisted under, so every attempt (including retries) can read it back. */
const QUEUE_WORKTREES_TAG = "queue_worktrees";
const QUEUE_GIT_PATHS_TAG = "queue_git_paths";
const SETUP_TAG = "setup";
const TEST_TAG = "test";
/** `run.tags` key the merge-queue worker stamps on every child it dispatches; its value is the queue run's id. */
export const QUEUE_CHILD_TAG = "queue_child_of";

/** `p`, realpath-resolved and required to sit under realpath-resolved `root`; throws on a missing path or a symlink escape. */
function validateQueueWorktree(root: string, p: string): string {
  let real: string;
  try { real = realpathSync(p); }
  catch (e) { throw new UsageError(`${p}: not a real path (${e instanceof Error ? e.message : String(e)})`); }
  if (real !== root && !real.startsWith(root + sep)) {
    throw new UsageError(`${p}: not an owner worktree under ${root}`);
  }
  if (real === root) throw new UsageError(`${p}: not an owner worktree under ${root}`);
  return real;
}

const branchRef = /^ref: refs\/heads\/([A-Za-z0-9][A-Za-z0-9._/-]*)\n?$/;
const remoteHeadRef = /^ref: refs\/remotes\/origin\/([A-Za-z0-9][A-Za-z0-9._/-]*)\n?$/;

function regularFile(path: string): string {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || realpathSync(path) !== path) {
    throw new UsageError(`${path}: expected a regular file without symlinks`);
  }
  return readFileSync(path, "utf8");
}

function optionalGitDir(path: string): void {
  try {
    const stat = lstatSync(path);
    if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(path) !== path) {
      throw new UsageError(`${path}: git metadata escapes main repository`);
    }
  } catch (e) {
    if (!(e instanceof Error) || !("code" in e) || e.code !== "ENOENT") throw e;
  }
}

/** Read linked-worktree metadata without executing Git. Every path is anchored to the main repository. */
export function resolveQueueGitPaths(mainCheckout: string, paths: string[]): { worktrees: string[]; gitPaths: QueueGitPaths[]; keptIndices: number[] } {
  if (paths.length === 0) return { worktrees: [], gitPaths: [], keptIndices: [] };
  const main = realpathSync(mainCheckout);
  const root = realpathSync(join(main, ".maestro", "worktrees"));
  if (root !== join(main, ".maestro", "worktrees")) throw new UsageError(`${root}: owner worktree root escapes main checkout`);
  const common = realpathSync(join(main, ".git"));
  if (common !== join(main, ".git")) throw new UsageError(`${main}: main git directory is outside checkout`);
  for (const name of ["objects", "refs", "refs/heads", "logs", "logs/refs"]) {
    const p = join(common, name);
    if (realpathSync(p) !== p) throw new UsageError(`${p}: git metadata escapes main repository`);
  }
  const worktreeMetaRoot = realpathSync(join(common, "worktrees"));
  if (worktreeMetaRoot !== join(common, "worktrees")) throw new UsageError(`${common}: linked worktree metadata escapes main repository`);
  optionalGitDir(join(common, "refs", "remotes"));
  optionalGitDir(join(common, "refs", "remotes", "origin"));
  const remoteHead = join(common, "refs", "remotes", "origin", "HEAD");
  let hasRemoteHead = false;
  try { lstatSync(remoteHead); hasRemoteHead = true; }
  catch (e) { if (!(e instanceof Error) || !("code" in e) || e.code !== "ENOENT") throw e; }
  // A local-only repository has no origin/HEAD; its main checkout HEAD still names
  // the branch whose ref and reflog must stay protected.
  const defaultMatch = hasRemoteHead
    ? remoteHeadRef.exec(regularFile(remoteHead))
    : branchRef.exec(regularFile(join(common, "HEAD")));
  if (!defaultMatch || defaultMatch[1] === "HEAD" || defaultMatch[1]!.includes("..")) {
    throw new UsageError(`${main}: cannot resolve the default branch`);
  }
  const defaultBranch = defaultMatch[1]!;
  const kept = paths.flatMap((p, index) => {
    try { lstatSync(p); }
    catch (e) {
      if (e instanceof Error && "code" in e && e.code === "ENOENT") return [];
      throw e;
    }
    return [{ path: p, index }];
  });
  const worktrees = kept.map(({ path }) => validateQueueWorktree(root, path));
  const gitPaths = worktrees.map((wt) => {
    const link = regularFile(join(wt, ".git"));
    const match = /^gitdir: ([^\n]+)\n?$/.exec(link);
    if (!match) throw new UsageError(`${wt}: malformed .git link`);
    const gitdir = realpathSync(resolve(wt, match[1]!));
    if (dirname(gitdir) !== worktreeMetaRoot) throw new UsageError(`${wt}: gitdir is outside main worktrees metadata`);
    if (resolve(gitdir, regularFile(join(gitdir, "gitdir")).trim()) !== join(wt, ".git")) {
      throw new UsageError(`${wt}: gitdir does not link back to this worktree`);
    }
    const linkedCommon = realpathSync(resolve(gitdir, regularFile(join(gitdir, "commondir")).trim()));
    if (linkedCommon !== common) throw new UsageError(`${wt}: commondir does not match main repository`);
    const head = branchRef.exec(regularFile(join(gitdir, "HEAD")));
    if (!head || head[1]!.includes("..") || head[1] === defaultBranch) {
      throw new UsageError(`${wt}: HEAD is detached, invalid, or on the default branch`);
    }
    return { gitdir, common, defaultBranch };
  });
  return { worktrees, gitPaths, keptIndices: kept.map(({ index }) => index) };
}

/**
 * The queue worktree allowlist a run persisted on dispatch, read back for every later
 * attempt (retries, escalations) and revalidated the same way as at dispatch time, so a
 * corrupted or hand-edited tag can only narrow or fail the retry, never widen `allowWrite`.
 * Throws UsageError on malformed JSON, a non-array/non-string entry, or any path that is
 * no longer a real owner worktree (including a symlink escape), or Git metadata
 * that no longer matches the persisted queue_git_paths snapshot.
 * A worktree that no longer exists (removed after its PR merged) is skipped, so the list only
 * narrows; one recreated at a snapshot path must still match its persisted queue_git_paths.
 */
export function queueWorktreesOf(run: Run, mainCheckout: string): string[] | undefined {
  const raw = run.tags[QUEUE_WORKTREES_TAG];
  if (raw === undefined) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); }
  catch (e) { throw new UsageError(`${run.id}: ${QUEUE_WORKTREES_TAG} tag is not valid JSON (${e instanceof Error ? e.message : String(e)})`); }
  if (!Array.isArray(parsed) || !parsed.every((p): p is string => typeof p === "string")) {
    throw new UsageError(`${run.id}: ${QUEUE_WORKTREES_TAG} tag is not an array of strings`);
  }
  const resolved = resolveQueueGitPaths(mainCheckout, parsed);
  const gitPaths = run.tags[QUEUE_GIT_PATHS_TAG];
  let persisted: unknown;
  try { persisted = gitPaths === undefined ? undefined : JSON.parse(gitPaths); } catch { persisted = undefined; }
  const surviving = Array.isArray(persisted) && persisted.length === parsed.length
    ? resolved.keptIndices.map((index) => persisted[index]) : undefined;
  if (gitPaths === undefined || surviving === undefined || JSON.stringify(surviving) !== JSON.stringify(resolved.gitPaths)) {
    throw new UsageError(`${run.id}: ${QUEUE_GIT_PATHS_TAG} tag does not match validated worktrees`);
  }
  return resolved.worktrees;
}

/** The mux `a` should be hosted/checked on: `ctx.mux` when it already matches, else freshly built from its own name. */
export function resolveMux(ctx: Ctx, muxName: string): Multiplexer {
  return muxName === ctx.mux.name ? ctx.mux : muxFor(muxName as MuxName, { runsDir: runsDir(ctx.cfg), store: ctx.store, env: ctx.env });
}

/** Opens a mux workspace when supported, keeping the git worktree usable if opening fails. */
export async function openWorktree(ctx: Ctx, added: Worktree, muxName: string, label: string): Promise<WorktreeState> {
  const mux = resolveMux(ctx, muxName);
  let ref: unknown = null;
  if (mux.capabilities.has("worktree") && mux.openWorktree) {
    try {
      ref = await mux.openWorktree({ path: added.path, label, mainCheckout: ctx.cfg.mainCheckout });
    } catch (e) {
      process.stderr.write(`maestro: could not open a workspace for ${added.path}: ${e instanceof Error ? e.message : String(e)}\n`);
    }
  }
  return { ...added, mux: mux.name, ref };
}

/** Briefs larger than this many bytes are passed as a file the worker is told to read. */
export const BRIEF_FILE_BYTES = 100_000;

export const runsDir = (cfg: Config): string => join(cfg.dir, "runs");

/** The checkout `cwd` is in (a linked worktree's own root), else `cwd` itself. */
function checkoutOf(cwd: string, env: Record<string, string>): string {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    }).trim() || cwd;
  } catch {
    return cwd;
  }
}

/** The package bin (src/cli/bin.ts or dist/cli/bin.js); its `_inbox-pending` skips the full CLI. */
const BIN_FILE = fileURLToPath(new URL(`../cli/bin${import.meta.url.endsWith(".ts") ? ".ts" : ".js"}`, import.meta.url));

/**
 * The bin beside `ctx.self`'s entry, so worker hooks run from the same checkout
 * as the runner (a driver remapped off a worktree must not hand its workers
 * hooks inside that worktree, #133); the loaded module's bin otherwise.
 */
function binFileFor(self: string[]): string {
  const entry = self[1];
  if (entry === undefined) return BIN_FILE;
  const sibling = join(dirname(entry), `bin${extname(entry) === ".ts" ? ".ts" : ".js"}`);
  return existsSync(sibling) ? sibling : BIN_FILE;
}

/**
 * Attempt `n` of `run` at `place`, not yet hosted (no `launched_at`). Builds the
 * runtime command now: the runner runs exactly this argv and env, and pipes
 * `<log minus .jsonl>.stdin` when the command has stdin.
 */
export function buildAttempt(
  ctx: Ctx,
  run: Run,
  n: number,
  place: { tier: Tier; model: string },
  role: Role,
  brief: string,
  fallbackReason?: string,
  resumeSession?: string,
  /** Which mux hosts this attempt; defaults to ctx.mux.name. A rerun inherits the attempt before it. */
  muxName?: string,
  briefFile?: string,
  /** Queue role only: this run's realpath-validated owner worktrees, frozen for the drain. */
  queueWorktrees?: string[],
  mcpUrl?: string,
): Attempt {
  const dir = runsDir(ctx.cfg);
  mkdirSync(dir, { recursive: true });
  // Minted only for the built-in merge-queue role itself, never for a caller-supplied
  // grant or a custom role that merely shares its name. If a project patches this role
  // and drops grants.queue, isQueueRole stays true but role.grants.queue is false, so
  // the worker gets no queue scope or sandbox profile; enqueue (Task 6) is expected to
  // detect that mismatch up front and report it as a configuration error, not dispatch.
  const isQueueRole = role.name === MERGE_QUEUE_ROLE;
  // Merge-queue children (qa, reviewer) only report results; they never record sign-off verdicts (#159).
  // A plain --test run keeps its role's scopes: the test output is context, not a narrower task (#176).
  const queueChild = run.tags[QUEUE_CHILD_TAG] !== undefined;
  const token = mintToken(ctx.store, run.id, ctx.now(), [...(run.task_tree ? [`tasks:${run.task_tree}`] : []), ...(role.grants.issues ? ["issues"] : []), ...(role.grants.signoff && !queueChild ? ["signoff"] : []), ...(isQueueRole ? ["queue"] : [])], { checkout: run.checkout, kind: "worker" });
  const task = run.task_tree ? ctx.store.tasks.list(run.task_tree).find(item => item.assignee === run.id) : undefined;
  const agentEvent = [...ctx.self, "_agent-event", `${run.id}/${n}`];
  const binFile = binFileFor(ctx.self);
  const inboxNudge = [ctx.self[0]!, binFile, "_inbox-pending", "--run", run.id];
  const log_path = join(dir, `${run.id}.${n}.jsonl`);
  const ctxProbe = (ctx as Ctx & { leaseDeps?: { hostProbe?: HostProbe } }).leaseDeps?.hostProbe;
  let cores: number | null;
  try { const value = (ctx.hostProbe ?? ctxProbe ?? realHostProbe()).cores(); cores = Number.isFinite(value) && value > 0 ? value : null; }
  catch { cores = null; }
  const loadThreshold = effectiveThreshold(ctx.cfg.leaseCapacity, cores);
  const testCommand = run.tags[TEST_TAG] === "true" ? ctx.cfg.workflow.test_command : undefined;
  const snapshot = worktreeTree(run.cwd, ctx.env);
  // A fallback attempt on the same tree reuses an earlier attempt's finished host test
  // instead of running the whole suite again (#165).
  const reused = testCommand && snapshot !== null ? reusableTestLog(ctx, run, n, snapshot, testCommand) : undefined;
  if (reused !== undefined) writeFileSync(testLogPath(log_path), reused);
  if (testCommand) {
    brief += `\n\nMaestro already ran \`${testCommand}\` on the host in ${run.cwd} ${reused !== undefined ? "for an earlier attempt of this run, on the same tree and HEAD you start on" : "before you started"}. Its full output is in ${testLogPath(log_path)}; the last line is \`maestro test exit <code>\`. Use it for the test results your task needs (it can be long: read the end first and search for failures) instead of running the test command again for them.`;
    brief += queueChild
      ? " This run only reports test results: report pass/fail totals, the exit code and every failure's details, edit nothing, and do not record sign-off verdicts (no `feature_signoff`, no `maestro feature signoff`) or start servers. Call qa_result exactly once with the totals and the failing test names."
      : " This output is context and does not narrow your task: still do everything the brief above asks.";
  }
  const queueSnapshot = isQueueRole ? resolveQueueGitPaths(ctx.cfg.mainCheckout, queueWorktrees ?? []) : undefined;
  const spec: CommandSpec = {
    prompt: role.prompt,
    brief,
    model: place.model,
    access: role.access,
    grants: role.grants,
    docsPaths: ctx.cfg.docs_paths,
    checkout: run.checkout,
    inbox: { node: ctx.self[0]!, main: ctx.self[1]!, ...(mcpUrl ? { url: mcpUrl } : {}) },
    agentEvent,
    inboxNudge,
    agentFile: join(dir, `${run.id}.${n}.agent.md`),
    toolGuard: [ctx.self[0]!, binFile, "_tool-guard"],
    ...(place.tier.runtime === "claude" ? {
      leaseHook: [ctx.self[0]!, binFile, "_lease-hook"],
      hostGuard: [ctx.self[0]!, binFile, "_host-guard"],
    } : {}),
    ...(run.role === "qa" ? { qaResult: true } : {}),
    ...(run.task_tree ? { task: { tree: run.task_tree, ...(task ? { id: task.id } : {}) } } : {}),
    ...(queueSnapshot ? { queueWorktrees: queueSnapshot.worktrees,
      queueGitPaths: queueSnapshot.gitPaths, runsDir: dir } : {}),
    ...(testCommand ? { testLogPath: testLogPath(log_path) } : {}),
  };
  if (resumeSession !== undefined) spec.resumeSession = resumeSession;
  if (Buffer.byteLength(brief, "utf8") > BRIEF_FILE_BYTES) {
    if (briefFile !== undefined) writeFileSync(briefFile, brief);
    spec.briefFile = briefFile ?? run.brief_path;
  }
  const cmd = runtimeFor(place.tier.runtime).command(spec);
  for (const file of cmd.files ?? []) {
    const rel = relative(dir, file.path);
    if (!isAbsolute(file.path) || rel.startsWith("..") || isAbsolute(rel) || rel === "") throw new Error(`runtime file outside runs directory: ${file.path}`);
    writeFileSync(file.path, file.content, { mode: 0o600 });
  }
  const stdinPath = join(dir, `${run.id}.${n}.stdin`);
  if (cmd.stdin !== undefined) writeFileSync(stdinPath, cmd.stdin);
  else rmSync(stdinPath, { force: true });
  const prepareCommands = [
    ...(run.tags[SETUP_TAG] === "true" && ctx.cfg.workflow.setup_command ? [ctx.cfg.workflow.setup_command] : []),
    ...(role.prepare ?? []),
  ];
  const prepareKinds = [
    ...(run.tags[SETUP_TAG] === "true" && ctx.cfg.workflow.setup_command ? ["setup" as const] : []),
    ...(role.prepare ?? []).map(() => "prepare" as const),
  ];
  const configEnv = { ...place.tier.env, ...role.env };
  const pinnedKeys = Object.keys(configEnv).filter((k) => !(cmd.env && k in cmd.env));
  const a: Attempt = {
    run_id: run.id,
    n,
    tier: place.tier.name,
    runtime: place.tier.runtime,
    model: place.model,
    argv: withPrepare(cmd.argv, prepareCommands, log_path, reused !== undefined ? undefined : testCommand, prepareKinds),
    // Config env (#379) lands after passthrough, tier then role; the runtime's own env stays last.
    env: { ...workerEnv({ ...ctx.env, MAESTRO_RUN_TOKEN: token, MAESTRO_AGENT_EVENT: JSON.stringify(agentEvent) }, ctx.cfg.env_passthrough, run.id),
      ...configEnv, ...(pinnedKeys.length ? { [PINNED_ENV]: pinnedKeys.join(",") } : {}), ...cmd.env },
    mux: muxName ?? ctx.mux.name,
    log_path,
    ...(loadThreshold !== undefined ? { load_threshold: loadThreshold } : {}),
  };
  const prefixCommands = [
    ...(run.tags[SETUP_TAG] === "true" && ctx.cfg.workflow.setup_command ? [{ kind: "setup", command: ctx.cfg.workflow.setup_command }] : []),
    ...(role.prepare ?? []).map(command => ({ kind: "prepare", command })),
    ...(testCommand && reused === undefined ? [{ kind: "test", command: testCommand }] : []),
  ];
  if (prefixCommands.length) writeFileSync(log_path.replace(/\.jsonl$/, ".prefix.json"), JSON.stringify(prefixCommands), { mode: 0o600 });
  else rmSync(log_path.replace(/\.jsonl$/, ".prefix.json"), { force: true });
  if (fallbackReason !== undefined) a.fallback_reason = fallbackReason;
  if (snapshot !== null) {
    a.tree = snapshot.tree;
    a.head = snapshot.head;
  }
  return a;
}

/** The newest earlier attempt of `run` whose host test of `testCommand` finished on this same tree and head. */
function reusableTestLog(ctx: Ctx, run: Run, n: number, snapshot: { tree: string; head: string }, testCommand: string): string | undefined {
  for (const prior of ctx.store.attempts(run.id).filter((x) => x.n < n).reverse()) {
    if (prior.tree !== snapshot.tree || prior.head !== snapshot.head) continue;
    const text = completedTestLog(prior.log_path, testCommand);
    if (text !== null) return text;
  }
  return undefined;
}

function workspaceFor(ctx: Ctx, run: Run, a: Attempt): unknown | undefined {
  if (run.worktree?.ref != null) return run.worktree.ref;
  const raw = ctx.store.muxState.get("worktree", run.checkout);
  if (raw === undefined) return undefined;
  try {
    const saved: unknown = JSON.parse(raw);
    if (saved !== null && typeof saved === "object" && "mux" in saved && "ref" in saved &&
      saved.mux === a.mux && saved.ref != null) return saved.ref;
  } catch {
    // Invalid saved state leaves the attempt in the mux's default workspace.
  }
  return undefined;
}

/**
 * Hosts an unhosted attempt, exactly once: claiming `launched_at` is the
 * compare-and-set, so concurrent callers start one runner. A host failure is
 * recorded on the attempt as its exit, then rethrown.
 */
export async function hostAttempt(ctx: Ctx, run: Run, a: Attempt): Promise<void> {
  const { store } = ctx;
  const claimed = store.tx(() => {
    // A concluded run never gets a new worker.
    if (store.getRun(run.id)?.concluded_at !== undefined) return false;
    // A stop on any attempt of the run wins over a rerun not yet hosted: end this one as stopped.
    const stopped = store.attempts(run.id).find((x) => x.stop_requested_at !== undefined);
    if (stopped) {
      const at = ctx.now();
      store.casAttempt(run.id, a.n, { launched_at: undefined }, {
        launched_at: at,
        stop_requested_at: at,
        stop_reason: stopped.stop_reason ?? "stop",
        exit_code: 137,
        ended_at: at,
      });
      return false;
    }
    return store.casAttempt(run.id, a.n, { launched_at: undefined }, { launched_at: ctx.now() });
  });
  if (!claimed) return;
  let ref: unknown;
  let mux: Multiplexer;
  try {
    // The runner spawns the worker itself with `a.env` from the store; host() only needs
    // to start the runner, so the worker's token stays out of its argv, logs and reports.
    const { MAESTRO_RUN_TOKEN: _token, ...hostEnv } = a.env;
    mux = resolveMux(ctx, a.mux);
    const workspace = workspaceFor(ctx, run, a);
    ref = await mux.host({
      runId: run.id,
      n: a.n,
      argv: [...ctx.self, "_run", `${run.id}/${a.n}`],
      cwd: run.cwd,
      env: hostEnv,
      label: `${run.role}@${a.tier}: ${run.label}`,
      ...(workspace != null ? { workspace } : {}),
    });
  } catch (e) {
    recordHostFailure(ctx, run, a, e);
    throw e;
  }
  if (ref === undefined || ref === null) return;
  // The worker is running now: losing a lock race on its pane_ref is not a host failure (#137).
  // Try once here; while it stays busy, keep retrying in the background until the startup
  // deadline, so a wait batch hosting this attempt keeps polling its other runs (#167).
  try {
    store.casAttempt(run.id, a.n, { pane_ref: undefined }, { pane_ref: ref });
  } catch (e) {
    if (!isBusy(e)) await untracked(ctx, run, a, mux, ref, e);
    const saving = retryPaneRef(ctx, run, a, mux, ref).catch(() => { /* recorded on the attempt */ });
    inFlight.add(saving);
    void saving.finally(() => inFlight.delete(saving));
    return;
  }
  await notifyStarted({ mux, ref, role: run.role, tier: a.tier, label: run.label });
}

/** Background pane_ref saves still retrying a busy lock. */
const inFlight = new Set<Promise<void>>();

/** Resolves once every background pane_ref save has landed or given up (for tests and shutdown). */
export async function paneRefSaves(): Promise<void> {
  while (inFlight.size > 0) await Promise.all(inFlight);
}

async function retryPaneRef(ctx: Ctx, run: Run, a: Attempt, mux: Multiplexer, ref: unknown): Promise<void> {
  const deadline = ctx.now() + PANE_REF_DEADLINE_MS;
  for (let delay = 50; ; delay = Math.min(delay * 2, 1000)) {
    await new Promise((r) => setTimeout(r, delay));
    try {
      ctx.store.casAttempt(run.id, a.n, { pane_ref: undefined }, { pane_ref: ref });
      break;
    } catch (e) {
      if (!isBusy(e) || ctx.now() >= deadline) await untracked(ctx, run, a, mux, ref, e);
    }
  }
  try {
    await notifyStarted({ mux, ref, role: run.role, tier: a.tier, label: run.label });
  } catch { /* the start notice is best effort here: nobody awaits it */ }
}

/** A worker nobody can track must not keep running: close its pane, fail the host and rethrow. */
async function untracked(ctx: Ctx, run: Run, a: Attempt, mux: Multiplexer, ref: unknown, e: unknown): Promise<never> {
  try { await mux.close(ref); } catch { /* best effort: the pane may already be gone */ }
  try { recordHostFailure(ctx, run, a, e); } catch { /* still locked: wait ends it as never started; an attempt already ended is left as it is */ }
  throw e;
}

/** How long hostAttempt keeps retrying a busy pane_ref save; matches wait's startup limit. */
export const PANE_REF_DEADLINE_MS = 60_000;

function recordHostFailure(ctx: Ctx, run: Run, a: Attempt, e: unknown): void {
  const at = ctx.now();
  const reading = a.started_at === undefined ? failureReading(ctx.hostProbe ?? realHostProbe(), a.load_threshold, at) : {};
  ctx.store.casAttempt(run.id, a.n, { stop_requested_at: undefined, exit_code: undefined }, {
    stop_requested_at: at,
    stop_reason: `host failed: ${e instanceof Error ? e.message : String(e)}`,
    exit_code: 127,
    ended_at: at,
    ...reading,
  });
}

/** An ended attempt's parse, tolerant of a log that was never written. */
function parseAttempt(a: Attempt): Parsed {
  return runtimeFor(a.runtime).parse(existsSync(a.log_path) ? readFileSync(a.log_path, "utf8") : "");
}

/**
 * Concludes `run` as its attempts now stand (used when hosting its first
 * attempt fails outright), so it never sits in `status --active` forever
 * with no way for the caller to `wait` on it.
 */
export async function concludeHostFailure(ctx: Ctx, run: Run): Promise<void> {
  const { store, cfg } = ctx;
  store.tx(() => {
    if (store.getRun(run.id)?.concluded_at !== undefined) return;
    const atts = store.attempts(run.id);
    const attempt = atts.at(-1);
    if (attempt) atts[atts.length - 1] = resolveAttemptLoadVerdict(ctx, run, attempt);
    const report = buildReport(run, atts, parseAttempt, cfg.mainCheckout, ctx.now());
    concludeRun(store, run.id, { status: report.status, report }, ctx.now());
  });
  await finishWorktree(ctx, run.id);
}

export type QuestionPending = { run_id: string; pending: WaitResult["pending"]; questions: WaitResult["questions"] };

/** Starts a run (the spec's "Flow of dispatch"). Returns `{run_id}` when detached, else waits for a report or question. */
export async function dispatch(ctx: Ctx, o: DispatchOpts): Promise<({ run_id: string } | { run_id: string; status: "waiting_lease"; lease_position: number } | Report | QuestionPending) & { warning?: string }> {
  const { cfg, store } = ctx;
  if (o.brief.includes("\0")) throw new UsageError("the brief contains a NUL byte");
  if (o.leasePriority !== undefined && o.leasePriority !== ROUTINE_LEASE_PRIORITY && o.leasePriority !== MERGE_QUEUE_LEASE_PRIORITY) {
    throw new UsageError("lease priority must be 0 or 1");
  }
  if (o.task !== undefined) validateTask(store, o.task);
  await sweepWorktrees(ctx);
  const role = Object.hasOwn(cfg.roles, o.role) ? cfg.roles[o.role] : undefined;
  if (!role) throw new RoutingError(`unknown role ${o.role}; known: ${Object.keys(cfg.roles).join(", ")}`);
  if (o.setup && role.access === "read") throw new UsageError(o.role + ": setup only applies to docs or write access");
  if (o.test && role.access === "read") throw new UsageError(o.role + ": test only applies to docs or write access");
  if (role.name === MERGE_QUEUE_ROLE && hasHostPrefix(ctx, {
    role: role.name,
    tags: {
      ...Object.fromEntries(Object.entries(o.tags ?? {}).filter(([key]) => key !== SETUP_TAG && key !== TEST_TAG && key !== QUEUE_CHILD_TAG)),
      ...(o.setup ? { [SETUP_TAG]: "true" } : {}),
      ...(o.test ? { [TEST_TAG]: "true" } : {}),
      ...(o.queueChildOf !== undefined ? { [QUEUE_CHILD_TAG]: o.queueChildOf } : {}),
    },
  })) {
    throw new UsageError("merge-queue cannot run a host prefix; the merge-queue session is never leased");
  }
  const warning = [
    o.setup && !cfg.workflow.setup_command ? "setup requested but workflow.setup_command is not set; dependencies were not refreshed" : undefined,
    o.test && !cfg.workflow.test_command ? "test requested but workflow.test_command is not set; the worker was given no test output" : undefined,
  ].filter(Boolean).join("; ") || undefined;
  if (o.queueWorktrees !== undefined && role.name !== MERGE_QUEUE_ROLE) {
    throw new UsageError(`${o.role}: queueWorktrees is only accepted for the ${MERGE_QUEUE_ROLE} role`);
  }
  const queueSnapshot = role.name === MERGE_QUEUE_ROLE ? resolveQueueGitPaths(cfg.mainCheckout, o.queueWorktrees ?? []) : undefined;
  const queueWorktrees = queueSnapshot?.worktrees;
  const reviewId = o.tags?.reviews;
  const reviewRun = reviewId !== undefined ? store.getRun(reviewId) : undefined;
  const reviewAttempt = reviewRun !== undefined ? store.attempts(reviewRun.id).at(-1) : undefined;
  const snapshots = new Map(store.budget.snapshots().map((s) => [s.runtime, s]));
  const place = await pick(cfg, role, {
    requested: o.tier,
    ...(reviewAttempt ? { reviewsRuntime: reviewAttempt.runtime } : {}),
    ...(reviewId !== undefined && reviewRun === undefined ? { reviewsMissing: reviewId } : {}),
    usage: store.modelUsage(ctx.now() - USAGE_WINDOW_MS),
    now: ctx.now(),
    briefChars: o.brief.length,
    probe: ctx.probe,
    budgets: { snapshots, overrides: store.budget.overrides() },
  });
  const mcpUrl = await mcpUrlForAttempt(ctx, place.tier.runtime);
  budgetRefresherFor(ctx).kick([...subscriptions(cfg.billing)], ctx.now());

  const now = ctx.now();
  const id = newRunId(role.name, now);
  const checkout = checkoutOf(o.cwd, ctx.env);
  let controller = checkoutOf(o.controllerCwd ?? o.cwd, ctx.env);
  try { controller = realpathSync(controller); } catch { /* retain the unresolved checkout path */ }
  let runCheckout = checkout;
  let runCwd = o.cwd;
  let worktree: Run["worktree"];
  if (o.worktree ?? role.worktree) {
    const base = headOf(checkout, ctx.env);
    const added = addWorktree(cfg.mainCheckout, id, base, cfg.worktree_links, ctx.env);
    worktree = await openWorktree(ctx, added, o.mux ?? ctx.mux.name, `${role.name}: ${o.label ?? ""}`);
    runCheckout = added.path;
    const subdir = relative(checkout, o.cwd);
    const mapped = join(added.path, subdir);
    runCwd = subdir && !subdir.startsWith("..") && !isAbsolute(subdir) && existsSync(mapped) ? mapped : added.path;
  }
  const timeout_s = Math.max(0, Math.round((o.timeoutMin ?? cfg.default_timeout_min) * 60));
  const runTags = { ...Object.fromEntries(Object.entries(o.tags ?? {}).filter(([key]) => key !== SETUP_TAG && key !== TEST_TAG && key !== QUEUE_CHILD_TAG)),
    ...(o.setup ? { [SETUP_TAG]: "true" } : {}), ...(o.test ? { [TEST_TAG]: "true" } : {}),
    ...(o.queueChildOf !== undefined ? { [QUEUE_CHILD_TAG]: o.queueChildOf } : {}),
    ...(queueSnapshot ? { [QUEUE_WORKTREES_TAG]: JSON.stringify(queueSnapshot.worktrees), [QUEUE_GIT_PATHS_TAG]: JSON.stringify(queueSnapshot.gitPaths) } : {}) };
  const run: Run = {
    id,
    role: role.name,
    requested_tier: o.tier ?? place.requested,
    tier_reason: place.why,
    label: o.label ?? "",
    tags: runTags,
    brief_path: join(runsDir(cfg), `${id}.brief.md`),
    checkout: runCheckout,
    controller,
    cwd: runCwd,
    ...(worktree ? { worktree } : {}),
    timeout_s,
    deadline_at: now + timeout_s * 1000,
    created_at: now,
    status: "pending",
    lease_priority: o.leasePriority ?? ROUTINE_LEASE_PRIORITY,
  };
  let first: Attempt;
  let leasePreflightBusy = false;
  try { first = store.tx(() => {
    const bound = o.task ? bindTask(store, o.task, run.id, now) : undefined;
    if (bound) run.task_tree = bound.tree_id;
    const given = o.queueChildOf !== undefined ? `${o.brief}\n\n${QUEUE_CHILD_NO_ASK}` : o.brief;
    const brief = bound ? `${frame({ id: bound.task.id, kind: "task", from: bound.task.created_by,
      body: `${bound.task.title}\n\n${bound.task.body ?? ""}` })}\n\n${given}` : given;
    const a = buildAttempt(ctx, run, 1, place, role, brief, place.fellBack && place.reason ? place.reason : undefined, undefined, o.mux, undefined, queueWorktrees, mcpUrl);
    writeFileSync(run.brief_path, brief);
    const commands = commandsFor(ctx, run, a);
    if (commands.length > 0) {
      store.cohorts.selectAndInsertRun(run, commands, ctx.now());
      run.had_host_prefix = true;
      run.prefix_identities = JSON.stringify(commands.map(({ kind, command }) => `${kind}: ${command.trim().replace(/\s+/g, " ")}`));
    } else {
      run.cohort = "brokered";
      run.cohort_identity = null;
      run.had_host_prefix = false;
      run.prefix_identities = JSON.stringify([]);
    }
    const baseline = run.cohort === "baseline";
    const at = now;
    run.status = commands.length > 0 && !baseline ? "waiting_lease" : "pending";
    run.deadline_at = commands.length === 0 || baseline ? at + timeout_s * 1000 : undefined;
    if (commands.length > 0 && !baseline) {
      run.lease_wait_ms = 0;
      run.lease_wait_started_at = at;
      run.lease_wait_until = null;
    }
    leasePreflightBusy = baseline ? false : checkLease(ctx, run, a);
    store.insertRun(run);
    store.insertAttempt(a);
    return a;
  }); } catch (error) {
    if (worktree) removeWorktree(cfg.mainCheckout, worktree, ctx.env);
    throw error;
  }
  try {
    const admission = await leaseThenHost(ctx, run, first, leasePreflightBusy);
    if (admission.queued) {
      if (o.detach) return { run_id: id, status: "waiting_lease", lease_position: admission.position, ...(run.had_host_prefix ? { cohort: run.cohort, cohort_identity: run.cohort_identity ?? null } : {}), ...(warning ? { warning } : {}) };
    } else {
      const fresh = store.getRun(id);
      const report = fresh?.report as Report | undefined;
      if (report && o.detach) return { ...report, ...(warning ? { warning } : {}) };
    }
  } catch (e) {
    await concludeHostFailure(ctx, run);
    if (e instanceof Error) e.message = `${e.message} (run_id: ${run.id})`;
    throw e;
  }
  if (o.detach) return { run_id: id, ...(run.had_host_prefix ? { cohort: run.cohort, cohort_identity: run.cohort_identity ?? null } : {}), ...(warning ? { warning } : {}) };
  const result = await wait(ctx, [id], undefined, { tasks: false });
  return { ...(result.reports[0] ?? { run_id: id, pending: result.pending, questions: result.questions }), ...(warning ? { warning } : {}) };
}
