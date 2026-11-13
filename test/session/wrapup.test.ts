import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { wrapupPrepare, wrapupFinalize, wrapupSummary } from "../../src/session/wrapup.ts";
import { sessionActivity, hasSessionComment } from "../../src/session/activity.ts";
import { mapToWorktrees, buildSummary, issueDigest, writeSummary } from "../../src/session/summary.ts";
import * as summaryModule from "../../src/session/summary.ts";
import { makeProject } from "../helpers/project.ts";
import { tempDir } from "../helpers/tmp.ts";
import { recordPath } from "../../src/serve/lifecycle.ts";
import { MuxUnavailable } from "../../src/mux/mux.ts";
import { namedWorktreePath } from "../../src/worktree/worktree.ts";
import { aggregateThroughput } from "../../src/lease/throughput.ts";

type FixtureOptions = {
  names?: string[];
  dirtyPaths?: string[];
  unverifiedRunPaths?: string[];
  paneRecheckUnknownPath?: string;
  missingPaneIdentityPath?: string;
  paneCloseThrowsPath?: string;
  mergedPaths?: string[];
  expireAfterFirstLookup?: boolean;
};

function fixture(options: FixtureOptions = {}) {
  const events: string[] = [];
  const mainCheckout = tempDir("maestro-session-wrapup-");
  const names = options.names ?? ["a", "b"];
  const worktrees = names.map((name, index) => ({
    path: namedWorktreePath(mainCheckout, `feat/${name}`), branch: `feat/${name}`, issue: `#${index + 1}`,
    status: "absent", pane: { pane: `pane-${name}`, path: join(mainCheckout, "wt", name), branch: `feat/${name}` }, activeRunIds: [`run-${name}`],
  }));
  const runPath = new Map(worktrees.flatMap((worktree) => worktree.activeRunIds.map((id: string) => [id, worktree.path] as const)));
  const stepStates = new Map<string, string>();
  const savedOutcomes = new Map<string, { outcome: string; status?: string }>();
  const completedSteps = new Set<string>();
  const committedPaths = new Set<string>();
  const seenRunLookups = new Set<string>();
  let held = false;
  let sessionState = "kicked_off";
  let now = 0;
  let expire = options.expireAfterFirstLookup === true;
  let queueStopCalls = 0;
  const paneChecks = new Map<string, number>();
  const closedPanes = new Set<string>();
  const eventLog = join(mainCheckout, "events.log");
  const fakeBin = join(mainCheckout, "fake-bin");
  mkdirSync(fakeBin);
  const gitBin = join(fakeBin, "git");
  const fakeGitSource = [
    `#!${process.execPath}`,
    `const fs = require("node:fs");`,
    `const argv = process.argv.slice(2);`,
    `const checkout = argv[0] === "-C" ? argv[1] : process.cwd();`,
    `const args = argv[0] === "-C" ? argv.slice(2) : argv;`,
    `const worktrees = JSON.parse(process.env.SESSION_WORKTREES || "[]");`,
    `const row = worktrees.find((item) => item.path === checkout);`,
    `const out = (value) => process.stdout.write(value + "\\n");`,
    `if (args[0] === "worktree" && args[1] === "list") { out(["worktree " + process.env.SESSION_MAIN + "\\nbranch refs/heads/main", ...worktrees.map((item) => "worktree " + item.path + "\\nbranch refs/heads/" + item.branch)].join("\\n\\n")); }`,
    `else if (args[0] === "rev-parse" && args.includes("--abbrev-ref")) { if (args.includes("HEAD")) out(row ? row.branch : "main"); else process.exit(1); }`,
    `else if (args[0] === "rev-parse" && args.some((arg) => arg.endsWith("@{upstream}"))) process.exit(1);`,
    `else if (args[0] === "rev-parse" && args.some((arg) => arg.endsWith("^{tree}"))) out("main-tree");`,
    `else if (args[0] === "merge-base" && args[1] === "--is-ancestor") { const item = worktrees.find((entry) => entry.branch === args[2]); if (item) fs.appendFileSync(process.env.SESSION_EVENT_LOG, "removal-check:" + item.path + "\\n"); process.exit(item && JSON.parse(process.env.SESSION_MERGED_PATHS || "[]").includes(item.path) ? 0 : 1); }`,
    `else if (args[0] === "worktree" && args[1] === "remove") fs.appendFileSync(process.env.SESSION_EVENT_LOG, "worktree-remove:" + args[2] + "\\n");`,
    `else if (args[0] === "merge-tree") out("branch-tree");`,
    `else if (args[0] === "status") { if (row && JSON.parse(process.env.SESSION_DIRTY_PATHS || "[]").includes(row.path)) out(" M changed.txt"); }`,
    `else process.exit(0);`,
  ].join("\n");
  writeFileSync(gitBin, fakeGitSource);
  chmodSync(gitBin, 0o755);
  const env = {
    PATH: [fakeBin, process.env.PATH ?? ""].filter(Boolean).join(":"),
    SESSION_EVENT_LOG: eventLog, SESSION_MAIN: mainCheckout,
    SESSION_WORKTREES: JSON.stringify(worktrees),
    SESSION_MERGED_PATHS: JSON.stringify(options.mergedPaths ?? []),
    SESSION_DIRTY_PATHS: JSON.stringify(options.dirtyPaths ?? []),
  };
  const record = (event: string) => { events.push(event); appendFileSync(eventLog, `${event}\n`); };
  const session = {
    latest: () => ({ id: 7, state: sessionState, startedAt: 0, prepareSeq: 2 }),
    get: () => ({ id: 7, state: sessionState, startedAt: 0, prepareSeq: 2 }),
    getPrepare: () => worktrees.map(worktree => ({ ...worktree, status: "live" })),
    setOutcome: (_id: number, path: string, value: { outcome: string; status?: string }) => { savedOutcomes.set(path, value); },
    outcomes: () => Object.fromEntries(savedOutcomes),
    storePrepare: () => 2,
    setState: (_id: number, state: string) => { sessionState = state; },
    stepState: (_id: number, step: string, key: string) => stepStates.get(`${step}:${key}`),
    stepStarted: (_id: number, step: string, key: string) => { stepStates.set(`${step}:${key}`, "started"); },
    stepDone: (_id: number, step: string, key: string) => { stepStates.set(`${step}:${key}`, "done"); completedSteps.add(`${step}:${key}`); },
    stepFailed: (_id: number, step: string, key: string) => { stepStates.set(`${step}:${key}`, "failed"); },
    get state() { return sessionState; },
  };
  const store: any = {
    sessionLock: { acquire: () => { if (held) return false; held = true; return true; }, release: () => { held = false; }, get held() { return held; } },
    session,
    muxState: { get: (_kind: string, path: string) => {
      const worktree = worktrees.find(row => row.path === path);
      return worktree ? JSON.stringify({ mux: "herdr", ref: options.missingPaneIdentityPath && path.endsWith(`/feat-${options.missingPaneIdentityPath}`) ? null : { pane: worktree.pane.pane }, links: [], issue: worktree.issue }) : undefined;
    }, delete: () => {} },
    ports: { release: () => {} },
    getRun: (id: string) => {
      const path = runPath.get(id);
      if (path && !seenRunLookups.has(id)) { seenRunLookups.add(id); record(`stop-runs:${path}`); }
      if (!path || options.unverifiedRunPaths?.some((name) => path.endsWith(`/feat-${name}`))) return undefined;
      return { id, status: "stopped", concluded_at: 1 };
    },
    attempts: () => [],
    throughput: { load: () => ({ runs: [], samples: [], leaseWaitRuns: [] }) },
    bypassEvents: { counts: () => ({ denied: 0, granted: 0, passed: 0, refused: 0 }) },
    listRuns: () => worktrees.flatMap(worktree => worktree.activeRunIds.map((id: string) => ({ id, cwd: worktree.path, checkout: worktree.path, status: "running" }))),
  };
  const ctx: any = {
    cfg: { mainCheckout, baseBranch: "main", worktree_links: [], services: {}, serve_tab: false, multiplexer: "herdr" }, env, now: () => now, store,
    mux: { name: "herdr", capabilities: new Set(), closeWorktree: async () => "closed" },
  };
  const deps: any = {
    mux: {
      findController: async ({ cwd }: { cwd: string }) => {
        record(`verify-pane-gone:${cwd}`);
        const checks = (paneChecks.get(cwd) ?? 0) + 1; paneChecks.set(cwd, checks);
        const selected = options.paneRecheckUnknownPath && cwd.endsWith(`/feat-${options.paneRecheckUnknownPath}`);
        if (options.missingPaneIdentityPath && cwd.endsWith(`/feat-${options.missingPaneIdentityPath}`)) return { state: "live", ref: undefined };
        if (selected && checks > 1) throw new MuxUnavailable("offline during pane re-check");
        if (options.expireAfterFirstLookup && expire) { expire = false; now += 100_000; }
        if (selected && checks === 1) return { state: "live", ref: `pane-${options.paneRecheckUnknownPath}` };
        const pane = worktrees.find(row => row.path === cwd)?.pane.pane ?? `pane-${cwd.split("/").at(-1)}`;
        return closedPanes.has(pane) ? { state: "absent" } : { state: "live", ref: { pane } };
      },
      close: async (ref: any) => {
        record("close-pane");
        if (options.paneCloseThrowsPath && ref.pane === `pane-${options.paneCloseThrowsPath}`) throw new MuxUnavailable("offline during pane close");
        closedPanes.add(ref.pane); return "closed";
      },
      closeWorktree: async (ref: any) => {
        const refText = JSON.stringify(ref);
        const worktree = worktrees.find((row) => row.pane.pane === ref?.pane || refText.includes(row.path) || refText.includes(row.branch)) ?? worktrees[0]!;
        record(`serve-stop:${worktree.path}`);
        record(`workspace-close:${worktree.path}`);
        return "closed";
      },
    },
    queueDriver: {
      status: () => ({ entries: [] }), resume: async () => {},
      stop: async () => { queueStopCalls++; record("queue-stop"); return { outcome: "stopped" }; },
    },
    git: (cwd: string, _env: Record<string, string>, ...args: string[]) => {
      if (args[0] === "worktree" && args[1] === "list") return [`worktree ${mainCheckout}\nbranch refs/heads/main\n`, ...worktrees.map(row => `worktree ${row.path}\nbranch refs/heads/${row.branch}\n`)].join("\n");
      const worktree = worktrees.find((row) => row.path === cwd);
      if (args[0] === "rev-parse" && args.includes("--abbrev-ref")) return worktree ? worktree.branch : "main";
      if (worktree && args[0] === "status") {
        record(`git-status:${cwd}`);
        const dirty = options.dirtyPaths?.includes(cwd) || JSON.parse(_env.SESSION_DIRTY_PATHS ?? "[]").includes(cwd);
        return dirty && !committedPaths.has(cwd) ? " M changed.txt\n" : "";
      }
      if (worktree && args.includes("commit")) { record(`wip-commit:${cwd}`); committedPaths.add(cwd); return ""; }
      if (args[0] === "log" && args.includes("--format=%B")) return "wrapup changes\n\nwip: wrapup 7";
      return "";
    },
    clock: { now: () => now, sleep: async () => {} },
  };
  const createServeRecord = (worktree: typeof worktrees[number]) => {
    const path = recordPath(mainCheckout, worktree.branch);
    mkdirSync(join(mainCheckout, ".maestro", "runs", "serve"), { recursive: true });
    writeFileSync(path, JSON.stringify({ port: 12345, pid: process.pid, started_at: 0, root: worktree.path }));
  };
  return { ctx, deps, events, eventLog, worktrees, completedSteps, stepStates, createServeRecord, get queueStopCalls() { return queueStopCalls; }, setNow(value: number) { now = value; } };
}

test("prepare snapshots multiple worktrees, bumps prepare sequence, and writes nothing else", async () => {
  const { ctx, deps } = fixture();
  deps.mux.findController = async () => ({ state: "absent" });
  const result = await wrapupPrepare(deps, ctx);
  assert.equal(result.sessionId, 7); assert.equal(result.prepareSeq, 2);
  assert.equal(result.worktrees.length, 2);
  assert.deepEqual(result.worktrees[0].pane, { pane: "pane-a" });
  assert.equal(result.worktrees[0].status, "absent");
  assert.equal(result.worktrees[0].issue, "#1");
  assert.deepEqual(result.worktrees[0].activeRunIds, ["run-a"]);
  assert.equal(ctx.store.sessionLock.held, false);
  assert.deepEqual(Object.keys(result).sort(), ["prepareSeq", "sessionId", "worktrees"]);
});

test("finalize rejects stale prepare sequence and outcome maps with missing or extra keys", async () => {
  const { ctx, deps, worktrees } = fixture();
  await assert.rejects(wrapupFinalize(deps, ctx, { sessionId: 7, prepareSeq: 1, outcomes: {} }), /prepare|sequence|stale/i);
  await assert.rejects(wrapupFinalize(deps, ctx, { sessionId: 7, prepareSeq: 2, outcomes: { [worktrees[0]!.path]: "safe" } }), /outcome|worktree|missing/i);
  await assert.rejects(wrapupFinalize(deps, ctx, { sessionId: 7, prepareSeq: 2, outcomes: { [worktrees[0]!.path]: "safe", [worktrees[1]!.path]: "idle", extra: "idle" } }), /outcome|worktree|extra/i);
});

test("all four outcomes run the full stop, verify, status, commit, serve, close, removal-check chain", async () => {
  const { ctx, deps, eventLog, worktrees, createServeRecord } = fixture({ names: ["a", "b", "c", "d"] });
  ctx.env.SESSION_DIRTY_PATHS = JSON.stringify(worktrees.map((worktree) => worktree.path));
  for (const worktree of worktrees) createServeRecord(worktree);
  const outcomes = Object.fromEntries(worktrees.map((worktree, index) => [worktree.path, ["safe", "idle", "timeout", "unreachable"][index]]));
  const result = await wrapupFinalize(deps, ctx, { sessionId: 7, prepareSeq: 2, outcomes });
  assert.equal(result.done, true);
  const events = readFileSync(eventLog, "utf8").trim().split("\n");
  for (const worktree of worktrees) {
    const path = worktree.path;
    const chain = [`stop-runs:${path}`, `verify-pane-gone:${path}`, `git-status:${path}`, `wip-commit:${path}`, `serve-stop:${path}`, `workspace-close:${path}`, `removal-check:${path}`];
    const indexes = chain.map((event) => events.indexOf(event));
    assert.ok(indexes.every((index) => index >= 0), `${path}: missing ${chain.filter((_event, i) => indexes[i] < 0).join(", ")}`);
    assert.ok(indexes.every((index, i) => i === 0 || indexes[i - 1]! < index), `${path}: ${chain.join(" < ")} was out of order`);
  }
});

test("prepared absent worktree is finalized without a controller outcome", async () => {
  const setup = fixture({ names: ["a", "b"], dirtyPaths: [] });
  const [absent, live] = setup.worktrees;
  setup.ctx.store.session.getPrepare = () => [{ ...absent, status: "absent" }, { ...live, status: "live" }];
  const find = setup.deps.mux.findController;
  setup.deps.mux.findController = async (input: { cwd: string }) => input.cwd === absent!.path ? { state: "absent" } : find(input);
  const git = setup.deps.git;
  let committed = false;
  setup.deps.git = (cwd: string, env: Record<string, string>, ...args: string[]) => {
    if (cwd === absent!.path && args.includes("commit")) committed = true;
    if (cwd === absent!.path && args[0] === "status") { git(cwd, env, ...args); return committed ? "" : " M changed.txt\n"; }
    return git(cwd, env, ...args);
  };
  setup.ctx.env.SESSION_MERGED_PATHS = JSON.stringify([absent!.path]);
  setup.createServeRecord(absent!);
  const result = await wrapupFinalize(setup.deps, setup.ctx, { sessionId: 7, prepareSeq: 2, outcomes: { [live!.path]: "safe" } });
  assert.deepEqual(result.results[absent!.path], { ok: true });
  const events = readFileSync(setup.eventLog, "utf8").trim().split("\n");
  const chain = ["stop-runs", "git-status", "wip-commit", "serve-stop", "workspace-close", "removal-check", "worktree-remove"].map(name => events.indexOf(`${name}:${absent!.path}`));
  assert.ok(chain.every((index, i) => index >= 0 && (i === 0 || chain[i - 1]! < index)), String(chain));
  assert.equal(setup.ctx.store.session.state, "finalized");
  const summary = await wrapupSummary(setup.deps, setup.ctx, { sessionId: 7 });
  assert.match(readFileSync(summary.docPath!, "utf8"), /no controller/);
});

test("unverified pane re-check, including MuxUnavailable, skips every cleanup step", async () => {
  const { ctx, deps, events, worktrees } = fixture({ paneRecheckUnknownPath: "a" });
  const path = worktrees[0]!.path;
  const outcomes = Object.fromEntries(worktrees.map((worktree) => [worktree.path, "timeout"]));
  const result = await wrapupFinalize(deps, ctx, { sessionId: 7, prepareSeq: 2, outcomes });
  assert.equal(result.results[path].skipped, true);
  assert.equal(events.some((event) => event.endsWith(path) && /git-status|wip-commit|serve-stop|workspace-close|removal-check/.test(event)), false);
});

test("missing pane identity is ledgered and leaves the session partial", async () => {
  const setup = fixture({ names: ["a"], missingPaneIdentityPath: "a" });
  const path = setup.worktrees[0]!.path;
  const result = await wrapupFinalize(setup.deps, setup.ctx, { sessionId: 7, prepareSeq: 2, outcomes: { [path]: "safe" } });
  assert.equal(result.results[path].skipped, true);
  assert.equal(setup.stepStates.get(`pane-check:${path}`), "failed");
  assert.equal(setup.ctx.store.session.state, "partial");
});

test("pane close failure is skipped and recorded failed", async () => {
  const setup = fixture({ names: ["a"], paneCloseThrowsPath: "a" });
  const path = setup.worktrees[0]!.path;
  const result = await wrapupFinalize(setup.deps, setup.ctx, { sessionId: 7, prepareSeq: 2, outcomes: { [path]: "safe" } });
  assert.equal(result.results[path].skipped, true);
  assert.equal(setup.stepStates.get(`pane-close:${path}`), "failed");
  assert.match(result.results[path].reason, /pane close|offline/i);
});

test("unverified run stop gates every outcome before git or service cleanup", async () => {
  const blocked = fixture({ names: ["a", "b", "c", "d"], unverifiedRunPaths: ["a"] });
  const failedPath = blocked.worktrees[0]!.path;
  const outcomes = Object.fromEntries(blocked.worktrees.map((worktree, index) => [worktree.path, ["safe", "idle", "timeout", "unreachable"][index]]));
  const result = await wrapupFinalize(blocked.deps, blocked.ctx, { sessionId: 7, prepareSeq: 2, outcomes });
  assert.equal(result.results[failedPath].skipped, true);
  for (const worktree of blocked.worktrees.slice(1)) assert.ok(result.results[worktree.path]);
  assert.equal(blocked.events.some((event) => event.endsWith(failedPath) && /git-status|wip-commit|serve-stop|workspace-close|removal-check/.test(event)), false);
});

test("finalize refuses the main checkout branch under a non-main name and detached HEAD", async () => {
  for (const branch of ["main", "trunk", "(detached HEAD)"]) {
    const { ctx, deps, worktrees } = fixture({ names: ["a"] });
    const path = worktrees[0]!.path;
    if (branch === "trunk") {
      const git = deps.git;
      deps.git = (cwd: string, env: Record<string, string>, ...args: string[]) =>
        (cwd === path || cwd === ctx.cfg.mainCheckout) && args[0] === "rev-parse" && args.includes("--abbrev-ref") ? "trunk" : git(cwd, env, ...args);
    }
    ctx.store.session.getPrepare = () => [{ ...worktrees[0], branch, status: "live" }];
    const result = await wrapupFinalize(deps, ctx, { sessionId: 7, prepareSeq: 2, outcomes: { [path]: "safe" } });
    assert.match(result.results[path].reason, /branch|detached/i);
  }
});

test("finalize acquires/releases lease per call and returns busy while another call holds it", async () => {
  const { ctx, deps, worktrees } = fixture(); ctx.store.sessionLock.acquire = () => false;
  const outcomes = Object.fromEntries(worktrees.map((worktree) => [worktree.path, "safe"]));
  assert.deepEqual(await wrapupFinalize(deps, ctx, { sessionId: 7, prepareSeq: 2, outcomes }), { busy: true });
  assert.deepEqual(await wrapupSummary(deps, ctx, { sessionId: 7 }), { busy: true });
});

test("retry reconciles an existing WIP commit, marked issue comment, and summary doc without repeating them", async () => {
  const { ctx, deps, worktrees, stepStates, completedSteps } = fixture({ names: ["a"] });
  const path = worktrees[0]!.path;
  const fixedNow = Date.UTC(2026, 10, 3, 0, 0);
  const instant = new Date(fixedNow);
  const stamp = `${instant.getUTCFullYear()}-${String(instant.getUTCMonth() + 1).padStart(2, "0")}-${String(instant.getUTCDate()).padStart(2, "0")}-${String(instant.getUTCHours()).padStart(2, "0")}${String(instant.getUTCMinutes()).padStart(2, "0")}`;
  const summaryPaths = [join(ctx.cfg.mainCheckout, ".maestro", "docs", "sessions", `${stamp}.md`)];
  const summaryDoc = "already written by the prior attempt";
  mkdirSync(join(ctx.cfg.mainCheckout, ".maestro", "docs", "sessions"), { recursive: true });
  for (const summaryPath of summaryPaths) {
    writeFileSync(summaryPath, summaryDoc);
    stepStates.set(`summary:${summaryPath}`, "started");
  }
  const docMtimes = summaryPaths.map((summaryPath) => statSync(summaryPath, { bigint: true }).mtimeNs);
  ctx.now = () => fixedNow;
  deps.clock.now = ctx.now;
  stepStates.set(`commit:${path}`, "started");
  stepStates.set("comment:#1", "started");
  let commitCalls = 0; let commentPosts = 0;
  const baseGit = deps.git;
  deps.git = (cwd: string, env: Record<string, string>, ...args: string[]) => {
    if (args[0] === "commit") commitCalls++;
    return baseGit(cwd, env, ...args);
  };
  deps.tracker = { search: async () => [{ ref: "#1", state: "closed" }], get: async () => ({ ref: "#1", state: "open" }), comment: async () => { commentPosts++; } };
  deps.prClient = { hasComment: async (_ref: string, marker: string) => marker === "<!-- maestro-session:7 -->" };
  const finalized = await wrapupFinalize(deps, ctx, { sessionId: 7, prepareSeq: 2, outcomes: { [path]: "safe" } });
  const summary = await wrapupSummary(deps, ctx, { sessionId: 7 });
  assert.equal(finalized.done, true); assert.equal(summary.done, true);
  assert.equal(commitCalls, 0); assert.equal(commentPosts, 0);
  const docWrites = summaryPaths.filter((summaryPath, index) =>
    readFileSync(summaryPath, "utf8") !== summaryDoc || statSync(summaryPath, { bigint: true }).mtimeNs !== docMtimes[index],
  ).length;
  assert.equal(docWrites, 0);
  assert.ok(completedSteps.has(`commit:${path}`));
  assert.ok(completedSteps.has("comment:#1"));
  assert.ok(completedSteps.has(`summary:${summaryPaths[0]}`));
});

test("per-worktree failure is isolated and the remaining checkout completes", async () => {
  const { ctx, deps, worktrees, events } = fixture();
  const failedPath = worktrees[0]!.path;
  deps.git = (cwd: string, _env: Record<string, string>, ...args: string[]) => {
    if (cwd === failedPath && args[0] === "status") { events.push(`git-status:${cwd}`); throw new Error("fake git failure"); }
    if (args[0] === "status") events.push(`git-status:${cwd}`);
    if (args[0] === "commit") events.push(`wip-commit:${cwd}`);
    if (args[0] === "rev-parse" && args.includes("--abbrev-ref")) return worktrees.find(row => row.path === cwd)?.branch ?? "main";
    return "";
  };
  const outcomes = Object.fromEntries(worktrees.map((worktree) => [worktree.path, "safe"]));
  const result = await wrapupFinalize(deps, ctx, { sessionId: 7, prepareSeq: 2, outcomes });
  assert.equal(result.results[failedPath].failed, true);
  assert.deepEqual(result.results[worktrees[1]!.path], { skipped: true, reason: "not merged" });
  assert.equal(ctx.store.session.state, "partial");
  assert.ok(events.includes(`git-status:${worktrees[1]!.path}`));
});

test("a clean finalize completes the queue step and ends the session finalized", async () => {
  const setup = fixture(); const { ctx, deps, worktrees } = setup;
  const outcomes = Object.fromEntries(worktrees.map((worktree) => [worktree.path, "safe"]));
  const result = await wrapupFinalize(deps, ctx, { sessionId: 7, prepareSeq: 2, outcomes });
  assert.equal(result.done, true);
  assert.equal(ctx.store.session.state, "finalized");
  assert.equal(setup.queueStopCalls, 1);
});

test("removal requires merged and clean check results from git", async () => {
  const { ctx, deps, worktrees, eventLog } = fixture({ names: ["merged-clean", "merged-dirty", "unmerged-clean"] });
  const [mergedClean, mergedDirty, unmergedClean] = worktrees;
  ctx.env.SESSION_MERGED_PATHS = JSON.stringify([mergedClean!.path, mergedDirty!.path]);
  ctx.env.SESSION_DIRTY_PATHS = JSON.stringify([mergedDirty!.path]);
  // The fake git executable answers the merge-base query used by imported isMerged.
  deps.git = (cwd: string, _env: Record<string, string>, ...args: string[]) => {
    if (args[0] === "rev-parse" && args.includes("--abbrev-ref")) return worktrees.find(row => row.path === cwd)?.branch ?? "main";
    if (args[0] === "status") return cwd === mergedDirty!.path ? " M changed.txt\n" : "";
    if (args[0] === "commit") return "";
    return "";
  };
  const outcomes = Object.fromEntries(worktrees.map((worktree) => [worktree.path, "idle"]));
  const result = await wrapupFinalize(deps, ctx, { sessionId: 7, prepareSeq: 2, outcomes });
  assert.ok(result.results[mergedClean!.path]);
  assert.ok(result.results[mergedDirty!.path]);
  assert.ok(result.results[unmergedClean!.path]);
  assert.deepEqual(result.results[mergedDirty!.path], { skipped: true, reason: "dirty" });
  assert.deepEqual(result.results[unmergedClean!.path], { skipped: true, reason: "not merged" });
  const events = readFileSync(eventLog, "utf8").trim().split("\n");
  assert.ok(events.includes(`worktree-remove:${mergedClean!.path}`));
  assert.equal(events.includes(`worktree-remove:${mergedDirty!.path}`), false);
  assert.equal(events.includes(`worktree-remove:${unmergedClean!.path}`), false);
});

test("finalize resumes the cursor after its budget without repeating completed worktrees", async () => {
  const { ctx, deps, events, worktrees } = fixture({ names: ["a", "b", "c"], expireAfterFirstLookup: true });
  const outcomes = Object.fromEntries(worktrees.map((worktree) => [worktree.path, "safe"]));
  const first = await wrapupFinalize(deps, ctx, { sessionId: 7, prepareSeq: 2, outcomes });
  assert.equal(first.done, false); assert.ok(first.next);
  const aStopsBefore = events.filter((event) => event === `stop-runs:${worktrees[0]!.path}`).length;
  const second = await wrapupFinalize(deps, ctx, { sessionId: 7, prepareSeq: 2, outcomes, cursor: first.next });
  assert.equal(second.done, true);
  assert.equal(events.filter((event) => event === `stop-runs:${worktrees[0]!.path}`).length, aStopsBefore);
  assert.equal(events.filter((event) => event === `stop-runs:${worktrees[1]!.path}`).length, 1);
});

test("finalize calls queueStop once per session, including on a retry", async () => {
  const setup = fixture(); const { ctx, deps, worktrees } = setup;
  const outcomes = Object.fromEntries(worktrees.map((worktree) => [worktree.path, "safe"]));
  await wrapupFinalize(deps, ctx, { sessionId: 7, prepareSeq: 2, outcomes });
  const retried = await wrapupFinalize(deps, ctx, { sessionId: 7, prepareSeq: 2, outcomes });
  assert.equal(retried.done, true);
  assert.equal(setup.queueStopCalls, 1);
});

test("summary uses a cursor across merged-PR budget boundaries without repeating completed pages", async () => {
  const { ctx, deps } = fixture({ names: ["a", "b"] }); const calls: Array<string | undefined> = [];
  let docsBefore = 0;
  deps.prClient = { listMergedSince: async (_since: string, options: { cursor?: string }) => {
    calls.push(options.cursor);
    return options.cursor ? { done: true, pulls: [] } : { done: false, next: "pull-page-2", pulls: [] };
  }, hasComment: async () => false };
  const first = await wrapupSummary(deps, ctx, { sessionId: 7 });
  assert.equal(first.done, false); assert.ok(first.next);
  docsBefore = calls.length;
  const second = await wrapupSummary(deps, ctx, { sessionId: 7, cursor: first.next });
  assert.equal(second.done, true);
  assert.deepEqual(calls, [undefined, "pull-page-2"]);
  assert.equal(calls.length, docsBefore + 1);
});

test("summary phase owns its lease and returns busy while another call holds it", async () => {
  const { ctx, deps } = fixture(); ctx.store.sessionLock.acquire = () => false;
  assert.deepEqual(await wrapupSummary(deps, ctx, { sessionId: 7 }), { busy: true });
});

test("activity and summary map PR heads and issue refs to their worktrees", () => {
  const worktrees = [{ path: "/repo/wt/a", branch: "feat/a", issue: "#11" }, { path: "/repo/wt/b", branch: "feat/b", issue: "#12" }];
  const mapped = mapToWorktrees({ pulls: [{ number: 8, branch: "feat/b" }], issues: [{ number: 11, ref: "#11" }] }, worktrees);
  assert.equal(mapped.pulls[0].worktree, "/repo/wt/b");
  assert.equal(mapped.issues[0].worktree, "/repo/wt/a");
});

test("buildSummary passes cfg before the temporary sqlite store to costRows", () => {
  const project = makeProject();
  try {
    const summary = buildSummary(project.ctx(), { marker: { startedAt: 100 }, worktrees: [], outcomes: {}, activity: {}, throughput: emptyThroughputReport() });
    assert.ok(Array.isArray(summary.costs));
  } finally { project.store.close(); }
});

test("safe reply status survives finalize and appears in the session summary", async () => {
  const { ctx, deps, worktrees } = fixture({ names: ["a"] });
  const path = worktrees[0]!.path;
  const finalized = await wrapupFinalize(deps, ctx, { sessionId: 7, prepareSeq: 2, outcomes: { [path]: { outcome: "safe", status: "review complete" } } });
  assert.equal(finalized.done, true);
  const result = await wrapupSummary(deps, ctx, { sessionId: 7 });
  assert.equal(result.done, true);
  assert.match(readFileSync(result.docPath!, "utf8"), /safe: review complete/);
});

test("rendered SAFE status cannot create an HTML comment or a session marker", () => {
  const project = makeProject();
  try {
    const status = "ready <!-- maestro-session:7 --> -->";
    const worktrees = [{ path: "/repo/wt/a", branch: "feat/a", issue: "#1" }];
    const outcomes = { "/repo/wt/a": { outcome: "safe" as const, status } };
    const summary = buildSummary(project.ctx(), { marker: { startedAt: 1 }, worktrees, outcomes, activity: {}, throughput: emptyThroughputReport() });
    const digest = issueDigest("#1", 7, "/summary.md", worktrees, outcomes, {}, new Set());
    for (const body of [summary.body, digest]) {
      assert.match(body, /ready &lt;!-- maestro-session:7 --&gt; --&gt;/);
    }
    assert.equal(digest.match(/<!-- maestro-session:7 -->/g)?.length, 1);
  } finally { project.store.close(); }
});

test("outcome ledger persists status in the sqlite store", () => {
  const project = makeProject();
  try {
    const id = project.store.session.start({ mainSha: "abc", startedAt: 1 });
    project.store.session.setOutcome(id, "/repo/wt/a", { outcome: "safe", status: "review complete" }, 2);
    project.store.session.setOutcome(id, "/repo/wt/b", { outcome: "idle" }, 2);
    assert.deepEqual(project.store.session.outcomes(id), {
      "/repo/wt/a": { outcome: "safe", status: "review complete" },
      "/repo/wt/b": { outcome: "idle" },
    });
    const summary = buildSummary(project.ctx(), { marker: { startedAt: 1 }, worktrees: [
      { path: "/repo/wt/a" }, { path: "/repo/wt/b" }, { path: "/repo/wt/c" }, { path: "/repo/wt/d" },
    ], outcomes: { ...project.store.session.outcomes(id), "/repo/wt/c": { outcome: "timeout", status: "ignored timeout detail" }, "/repo/wt/d": { outcome: "unreachable", status: "ignored unreachable detail" } }, activity: {}, throughput: emptyThroughputReport() });
    assert.match(summary.body, /a \(unknown branch\): safe: review complete/);
    assert.match(summary.body, /b \(unknown branch\): idle: no status/);
    assert.match(summary.body, /c \(unknown branch\): timeout/);
    assert.match(summary.body, /d \(unknown branch\): unreachable/);
    assert.doesNotMatch(summary.body, /ignored timeout detail|ignored unreachable detail/);
  } finally { project.store.close(); }
});

test("summary writes a collision-safe doc and posts digests only for open, unmarked issues", async () => {
  assert.equal("postDigests" in summaryModule, false);
  const { ctx, deps } = fixture({ names: ["a", "b"] }); const comments: Array<{ ref: string; body: string }> = [];
  deps.tracker = {
    search: async ({ kind }: { kind?: string }) => kind ? [] : [{ ref: "#1" }, { ref: "#2" }],
    get: async (ref: string) => ({ ref, state: "open" }),
    comment: async (ref: string, body: string) => { comments.push({ ref, body }); },
  };
  deps.prClient = { listMergedSince: async () => ({ done: true, pulls: [] }), hasComment: async () => false };
  const path = writeSummary(ctx, { date: "2026-11-03-1234", body: "truncated: issues" });
  const result = await wrapupSummary(deps, ctx, { sessionId: 7 });
  assert.equal(result.done, true);
  assert.match(path, /2026-11-03-1234(?:-2)?\.md$/);
  assert.deepEqual(comments.map(comment => comment.ref), ["#1", "#2"]);
  assert.ok(comments.every(comment => comment.body.includes("<!-- maestro-session:7 -->")));
});

test("summary retry keeps this session's suffixed doc when another session owns the base filename", async () => {
  const setup = fixture({ names: ["a"] });
  const date = "1970-01-01-0000";
  const dir = join(setup.ctx.cfg.mainCheckout, ".maestro", "docs", "sessions");
  mkdirSync(dir, { recursive: true });
  const foreign = join(dir, `${date}.md`);
  writeFileSync(foreign, "another session");
  const first = await wrapupSummary(setup.deps, setup.ctx, { sessionId: 7 });
  assert.equal(first.docPath, join(dir, `${date}-2.md`));
  setup.stepStates.set(`summary:${first.docPath}`, "started");
  setup.setNow(60_000);
  const retry = await wrapupSummary(setup.deps, setup.ctx, { sessionId: 7 });
  assert.equal(retry.docPath, first.docPath);
  assert.equal(readFileSync(foreign, "utf8"), "another session");
  assert.equal(setup.completedSteps.has(`summary:${first.docPath}`), true);
});

test("issue digest names its worktree, outcome, kept WIP commit, merged PR and summary doc", async () => {
  const setup = fixture({ names: ["a"] });
  const path = setup.worktrees[0]!.path;
  setup.ctx.store.session.setOutcome(7, path, { outcome: "safe", status: "review complete" });
  setup.stepStates.set(`commit:${path}`, "done");
  const comments: string[] = [];
  setup.deps.tracker = { search: async ({ kind }: { kind?: string }) => kind ? [] : [{ ref: "#1" }], get: async () => ({ state: "open" }), comment: async (_ref: string, body: string) => { comments.push(body); } };
  setup.deps.prClient = { listMergedSince: async () => ({ done: true, pulls: [{ number: 163, branch: "feat/a" }] }), hasComment: async () => false };
  const result = await wrapupSummary(setup.deps, setup.ctx, { sessionId: 7 });
  assert.equal(comments.length, 1);
  for (const fragment of [path, "feat/a", "safe: review complete", "wip: wrapup 7", "#163", result.docPath!, "<!-- maestro-session:7 -->"]) assert.ok(comments[0]!.includes(fragment), fragment);
});

test("summary activity omits tracker and PR sections with a note when integrations are unavailable", async () => {
  const { ctx, deps } = fixture();
  const result = await sessionActivity(deps, "2026-11-03T00:00:00Z", { budget: { expired: () => false } });
  assert.match(result.note, /tracker not configured/i);
  assert.equal(result.issues, undefined); assert.equal(result.pulls, undefined);
  const summary = await wrapupSummary(deps, ctx, { sessionId: 7 });
  assert.equal(summary.done, true);
  assert.match(summary.note, /tracker|GitHub/i);
});

test("resumed activity and summary show each missing-integration note once", async () => {
  const { deps } = fixture();
  const budget = { expired: () => false };
  const first = await sessionActivity(deps, "2026-11-03T00:00:00Z", { budget });
  const resumed = await sessionActivity(deps, "2026-11-03T00:00:00Z", { budget, cursor: first });
  const project = makeProject();
  try {
    const summary = buildSummary(project.ctx(), { marker: { startedAt: 100 }, worktrees: [], outcomes: {}, activity: resumed, throughput: emptyThroughputReport() });
    assert.equal(summary.body.match(/tracker not configured/g)?.length, 1);
    assert.equal(summary.body.match(/PR client not configured/g)?.length, 1);
  } finally { project.store.close(); }
});

test("activity uses injected tracker and PR fakes, caps 50 issue rows, and resumes merged PR pages", async () => {
  const { deps } = fixture(); const searches: any[] = []; const pages: any[] = [];
  deps.tracker = { search: async (query: any) => { searches.push(query); return Array.from({ length: 50 }, (_, i) => ({ ref: `#${i}` })); } };
  deps.prClient = { listMergedSince: async (since: string, options: any) => { pages.push({ since, ...options }); return { done: false, next: "pull-page-2", pulls: [] }; }, hasComment: async () => false };
  const budget = { expired: () => false };
  const first = await sessionActivity(deps, "2026-11-03T00:00:00Z", { budget });
  assert.ok(searches.every((query) => query.limit === 50));
  assert.equal(pages[0].since, "2026-11-03T00:00:00Z"); assert.equal(first.done, false);
  const resumed = await sessionActivity(deps, "2026-11-03T00:00:00Z", { budget, cursor: first.next });
  assert.equal(pages[1].cursor, "pull-page-2"); assert.equal(resumed.truncated.issues, true);
});

test("summary skips a touched issue that has closed or already has the session marker", async () => {
  const { ctx, deps } = fixture(); const comments: string[] = [];
  const checked: string[] = [];
  deps.tracker = {
    search: async ({ kind }: { kind?: string }) => kind ? [] : [{ ref: "#12" }, { ref: "#13" }],
    get: async (ref: string) => { checked.push(ref); return { ref, state: ref === "#12" ? "closed" : "open" }; },
    comment: async (ref: string) => { comments.push(ref); },
  };
  deps.prClient = {
    listMergedSince: async () => ({ done: true, pulls: [] }),
    hasComment: async (ref: string, marker: string) => ref === "#13" && marker === "<!-- maestro-session:7 -->",
  };
  const result = await wrapupSummary(deps, ctx, { sessionId: 7 });
  assert.equal(result.done, true);
  assert.deepEqual(checked, ["#12", "#13"]);
  assert.deepEqual(comments, []);
});

test("session comment lookup uses the hidden marker and defaults false without a PR client", async () => {
  const { deps } = fixture(); let lookedUp = "";
  deps.prClient = { hasComment: async (_ref: string, marker: string) => { lookedUp = marker; return true; } };
  assert.equal(await hasSessionComment(deps, "#11", 7), true);
  assert.equal(lookedUp, "<!-- maestro-session:7 -->");
  deps.prClient = undefined;
  assert.equal(await hasSessionComment(deps, "#11", 7), false);
});

const F9_WRAP_ASOF = 1_794_472_200_000; // 2026-11-12T08:30:00.000Z
const F9_WRAP_START = 1_794_470_400_000; // 2026-11-12T08:00:00.000Z
const F9_WINDOW = 14 * 24 * 60 * 60 * 1000;
const F9_UNIT = "heavy commands completed per hour";
const F9_GAP = [
  { runtime: "claude", coverage: "observed", counts: null },
  { runtime: "codex", coverage: "unobserved", counts: null },
  { runtime: "opencode", coverage: "unobserved", counts: null },
  { runtime: "grok", coverage: "unobserved", counts: null },
];

function emptyThroughputReport() {
  return aggregateThroughput({
    asOf: F9_WRAP_ASOF, windowMs: F9_WINDOW, minSamples: 5,
    runs: [], samples: [], leaseWaitRuns: [], session: null, coverage: F9_GAP,
  });
}

test("F9 S12 wrapup load failure keeps costs and writes only the unavailable section", async () => {
  const { ctx, deps } = fixture({ names: ["a"] });
  ctx.store.throughput = { load: () => { throw new Error("load failed"); } };
  ctx.store.bypassEvents = { counts: () => ({ denied: 0, granted: 0, passed: 0, refused: 0 }) };

  const result = await wrapupSummary(deps, ctx, { sessionId: 7 });
  assert.equal(result.done, true);
  const body = readFileSync(result.docPath!, "utf8");
  assert.match(body, /## Costs/);
  assert.ok(body.includes("## Throughput\n\nThroughput unavailable: load failed\n\n## Costs"), body);
  assert.doesNotMatch(body, /Unit: heavy commands completed per hour/);
  assert.doesNotMatch(body, /Window:/);
  assert.doesNotMatch(body, /### This session/);
  assert.doesNotMatch(body, /Lease wait/);
  assert.doesNotMatch(body, /Coverage:/);
});

test("F9 S12 wrapup sample import failure does not become the unavailable section", async () => {
  const { ctx, deps } = fixture({ names: ["a"] });
  const loaded = {
    id: "f9-import-run", checkout: ctx.cfg.mainCheckout, cohort: "brokered", createdAt: 0, concludedAt: 1,
    status: "done", leaseWaitMs: 0, leaseWaitStartedAt: null, prefixIdentities: null,
    loadAttributable: null, workerStartedAt: null,
  };
  ctx.store.throughput = { load: () => ({ runs: [loaded], samples: [], leaseWaitRuns: [] }) };
  ctx.store.getRun = (id: string) => id === loaded.id ? loaded : undefined;
  let laterAttemptVisited = false;
  ctx.store.attempts = () => [
    { n: 1, get log_path(): string { throw new Error("import exploded"); } },
    { n: 2, get log_path(): string { laterAttemptVisited = true; return ""; } },
  ];
  ctx.store.bypassEvents = { counts: () => ({ denied: 0, granted: 0, passed: 0, refused: 0 }) };

  const result = await wrapupSummary(deps, ctx, { sessionId: 7 });
  assert.equal(result.done, true);
  const body = readFileSync(result.docPath!, "utf8");
  assert.match(body, /## Costs/);
  assert.ok(body.includes("## Throughput"), body);
  assert.ok(body.includes("Unit: heavy commands completed per hour"), body);
  assert.doesNotMatch(body, /Throughput unavailable/);
  assert.equal(laterAttemptVisited, true, "a failed attempt import must not skip later attempts");
});

test("F9 S14 buildSummary places the formatter section after Started and before Costs", async () => {
  const project = makeProject();
  try {
    const { aggregateThroughput, formatThroughputSection } = await import("../../src/lease/throughput.ts");
    const report = aggregateThroughput({
      asOf: F9_WRAP_ASOF, windowMs: F9_WINDOW, minSamples: 5,
      runs: [], samples: [], leaseWaitRuns: [], session: null, coverage: F9_GAP,
    });
    const section = formatThroughputSection(report);
    assert.ok(section.startsWith("## Throughput\n\nUnit: " + F9_UNIT));
    assert.ok(section.endsWith("No open session."));

    const summary = buildSummary(project.ctx({ now: () => F9_WRAP_ASOF }), {
      marker: { startedAt: F9_WRAP_START }, worktrees: [], outcomes: {}, activity: {}, throughput: report,
    } as any);
    const body = summary.body;
    const started = body.indexOf("Started: 2026-11-12T08:00:00.000Z");
    const throughput = body.indexOf("## Throughput");
    const costs = body.indexOf("## Costs");
    assert.ok(started >= 0, body);
    assert.ok(started < throughput, `Started (${started}) must precede Throughput (${throughput})`);
    assert.ok(throughput < costs, `Throughput (${throughput}) must precede Costs (${costs})`);
    assert.ok(body.includes(`${section}\n\n## Costs`), "the blank line before ## Costs stays");
  } finally {
    project.store.close();
  }
});
