import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { wrapupPrepare, wrapupFinalize, wrapupSummary } from "../../src/session/wrapup.ts";
import { sessionActivity, hasSessionComment } from "../../src/session/activity.ts";
import { mapToWorktrees, buildSummary, issueDigest, writeSummary } from "../../src/session/summary.ts";
import * as summaryModule from "../../src/session/summary.ts";
import { makeProject } from "../helpers/project.ts";
import { tempDir } from "../helpers/tmp.ts";
import { recordPath } from "../../src/serve/lifecycle.ts";
import { MuxUnavailable } from "../../src/mux/mux.ts";
import { git, namedWorktreePath } from "../../src/worktree/worktree.ts";
import { aggregateThroughput } from "../../src/lease/throughput.ts";
import type { Ctx } from "../../src/dispatch/launch.ts";
import type { SessionDeps } from "../../src/session/deps.ts";
import type { FeatureAudit } from "../../src/feature/gate-audit-events.ts";
import { featureAudit } from "../../src/feature/audit.ts";
import { renderPlanGateAudits } from "../../src/session/audit-summary.ts";
import { currentRef } from "../../src/feature/ref.ts";
import type { Store } from "../../src/store/store.ts";
import { auditWorld, ESCALATION, gateEvent, HUMAN_APPROVED_REASON, seedBeta, seedComplete, type AuditFeature, type AuditWorld } from "../helpers/audit-fixture.ts";
import { fakeGh, type FakeGhIssue } from "../helpers/fake-gh.ts";

test("F7 wait-only feature audit leaves wrapup audit text unchanged", () => {
  const audit: FeatureAudit = { feature_key: "demo/F5", gates: [], waits: [{
    stage: "plan", path: "features/demo/F5/plan.md", revision_hash: "hash", cohort: "human-path",
    ready_at: "2031-01-01T00:00:00.000Z", ready_source: "gate_start", approval_commit: "commit",
    approval_at: "2031-01-01T01:00:00.000Z", wait_ms: 3600000,
  }] };
  assert.deepEqual(renderPlanGateAudits([audit]), []);
});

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
  const captures = new Map<string, { sessionId: number; prepareSeq: number; path: string; state: string }>();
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
    // Global setup isolates serve host state; a bare env would fall back to the user's ~/.local/state (#373).
    XDG_STATE_HOME: process.env.XDG_STATE_HOME!, MAESTRO_SERVE_HOST_PORT: "disabled",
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
    capture: (row: { sessionId: number; prepareSeq: number; path: string; state: string }) => {
      captures.set(`${row.prepareSeq}:${row.path}`, row);
    },
    captures: (id: number, prepareSeq: number) => [...captures.values()]
      .filter(row => row.sessionId === id && row.prepareSeq === prepareSeq)
      .sort((left, right) => left.path.localeCompare(right.path)),
    get state() { return sessionState; },
  };
  // Summary will not write while a prepared path has no terminal capture.
  // These cases call wrapupSummary without finalize, so record a no-audit row.
  for (const worktree of worktrees) {
    captures.set(`2:${worktree.path}`, { sessionId: 7, prepareSeq: 2, path: worktree.path, state: "none" });
  }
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

test("S6 finalize's queue-stop step is a no-op when features.merge_queue is false, leaving other steps untouched", async () => {
  const setup = fixture(); const { ctx, deps, worktrees } = setup;
  ctx.cfg.featureFlags = { merge_queue: false };
  const outcomes = Object.fromEntries(worktrees.map((worktree) => [worktree.path, "safe"]));
  const result = await wrapupFinalize(deps, ctx, { sessionId: 7, prepareSeq: 2, outcomes });
  assert.equal(result.done, true);
  assert.equal(setup.queueStopCalls, 0, "deps.queueDriver.stop must not be called while merge_queue is disabled");
  assert.equal(ctx.store.session.state, "finalized");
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

test("S2 no-record summary is byte-identical to the frozen pre-audit body", () => {
  const project = makeProject();
  try {
    const summary = buildSummary(project.ctx({ now: () => F9_WRAP_ASOF }), {
      marker: { startedAt: F9_WRAP_START }, worktrees: [], outcomes: {}, activity: {}, throughput: emptyThroughputReport(),
    });
    assert.equal(summary.body, "# Session summary\n\nStarted: 2026-11-12T08:00:00.000Z\n\n## Throughput\n\nUnit: heavy commands completed per hour\nHours: UTC\nWindow: 2026-10-29T08:30:00.000Z to 2026-11-12T08:30:00.000Z\n\nAggregate: baseline n/a, brokered n/a (unknown)\n\nOmitted:\n\nNo open session.\n\n## Costs\n\n\n## Worktrees\n\ntracker not configured\nPR client not configured\n");
    assert.doesNotMatch(summary.body, /Plan-gate audits/);
  } finally { project.store.close(); }
});

test("S2 none and resolution-failed captures add no bytes to the frozen summary", () => {
  const project = makeProject();
  try {
    const capturedAudits = [
      { path: "/repo/z-failed", state: "resolution-failed", reason: "branch missing" },
      { path: "/repo/a-none", state: "none" },
    ];
    const summary = buildSummary(project.ctx({ now: () => F9_WRAP_ASOF }), {
      marker: { startedAt: F9_WRAP_START }, worktrees: [], outcomes: {}, activity: {}, throughput: emptyThroughputReport(),
      capturedAudits,
    });
    assert.equal(summary.body, "# Session summary\n\nStarted: 2026-11-12T08:00:00.000Z\n\n## Throughput\n\nUnit: heavy commands completed per hour\nHours: UTC\nWindow: 2026-10-29T08:30:00.000Z to 2026-11-12T08:30:00.000Z\n\nAggregate: baseline n/a, brokered n/a (unknown)\n\nOmitted:\n\nNo open session.\n\n## Costs\n\n\n## Worktrees\n\ntracker not configured\nPR client not configured\n");
    assert.doesNotMatch(summary.body, /Plan-gate audits/);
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

test("summary reuses a done path whose body matches when a newer suffix differs", async () => {
  const setup = fixture({ names: ["a"] });
  const first = await wrapupSummary(setup.deps, setup.ctx, { sessionId: 7 });
  assert.equal(first.done, true);
  const dir = join(setup.ctx.cfg.mainCheckout, ".maestro", "docs", "sessions");
  const base = first.docPath!;
  const body = readFileSync(base, "utf8");
  const newer = join(dir, "1970-01-01-0000-2.md");
  writeFileSync(newer, "different summary\n");
  setup.stepStates.set(`summary:${newer}`, "done");
  const again = await wrapupSummary(setup.deps, setup.ctx, { sessionId: 7 });
  assert.equal(again.docPath, base);
  assert.equal(existsSync(join(dir, "1970-01-01-0000-3.md")), false);
  assert.equal(readFileSync(base, "utf8"), body);
  assert.equal(readFileSync(newer, "utf8"), "different summary\n");
});

test("summary prefers the highest done suffix when two summaries share the body", async () => {
  const setup = fixture({ names: ["a"] });
  const first = await wrapupSummary(setup.deps, setup.ctx, { sessionId: 7 });
  const dir = join(setup.ctx.cfg.mainCheckout, ".maestro", "docs", "sessions");
  const body = readFileSync(first.docPath!, "utf8");
  const tenth = join(dir, "1970-01-01-0000-10.md");
  const second = join(dir, "1970-01-01-0000-2.md");
  writeFileSync(tenth, body);
  setup.stepStates.set(`summary:${tenth}`, "done");
  writeFileSync(second, body);
  setup.stepStates.set(`summary:${second}`, "done");
  const again = await wrapupSummary(setup.deps, setup.ctx, { sessionId: 7 });
  assert.equal(again.docPath, tenth);
  assert.equal(existsSync(join(dir, "1970-01-01-0000-3.md")), false);
  assert.equal(existsSync(join(dir, "1970-01-01-0000-11.md")), false);
  assert.equal(readFileSync(first.docPath!, "utf8"), body);
  assert.equal(readFileSync(second, "utf8"), body);
  assert.equal(readFileSync(tenth, "utf8"), body);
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

type CaptureState = "audit" | "none" | "resolution-failed";
type CaptureRow = {
  sessionId: number;
  prepareSeq: number;
  path: string;
  feature_key?: string;
  audit?: FeatureAudit;
  state: CaptureState;
  reason?: string;
};

/** Flatten newlines, then escape the mockup's Markdown controls. Leave - . ! { } alone. */
function escapeAudit(value: string): string {
  return value.replace(/[\r\n]+/g, " ").replace(/[\\`*_[\]()#<>|]/g, (ch) => `\\${ch}`);
}

function gitExec(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

function commitPaths(cwd: string, files: string[], message: string): void {
  gitExec(cwd, "-c", "user.name=t", "-c", "user.email=t@t", "add", "--", ...files);
  gitExec(cwd, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", message);
}

function remember(world: AuditWorld, branch: string, issue?: string): string {
  const path = namedWorktreePath(world.root, branch);
  mkdirSync(dirname(path), { recursive: true });
  world.store.muxState.set("worktree", path, JSON.stringify(issue ? { issue } : {}));
  return path;
}

function moveToNamed(world: AuditWorld, cwd: string, branch: string, issue?: string): string {
  const path = remember(world, branch, issue);
  gitExec(world.root, "worktree", "remove", "--force", cwd);
  gitExec(world.root, "worktree", "add", "-q", path, branch);
  return path;
}

function addNamed(world: AuditWorld, branch: string, issue?: string): string {
  const path = remember(world, branch, issue);
  gitExec(world.root, "worktree", "add", "-q", "-b", branch, path, "HEAD");
  return path;
}

function diverge(path: string): void {
  writeFileSync(join(path, "diverge.txt"), `${path}\n`);
  commitPaths(path, ["diverge.txt"], "diverge");
}

function enableTracker(world: AuditWorld): void {
  appendFileSync(join(world.root, ".maestro", "config.yml"), "issue_tracker: {kind: github, repo: o/r}\n");
  commitPaths(world.root, [".maestro/config.yml"], "tracker");
}

function installGh(world: AuditWorld, issues: FakeGhIssue[]): ReturnType<typeof fakeGh> {
  const dir = join(world.parent, "gh-bin");
  const gh = fakeGh(dir, {
    labels: [{ name: "feature", color: "ededed", description: "feature" }],
    issues,
    nextNumber: 1000,
  });
  world.env.PATH = `${dir}:${world.env.PATH}`;
  return gh;
}

function issue(number: number, body: string): FakeGhIssue {
  return {
    id: 1000 + number, number, title: `Issue ${number}`, body, state: "open", labels: ["feature"], type: null,
    html_url: `https://github.com/o/r/issues/${number}`,
  };
}

const PRD_MARKER = "PRD: .maestro/docs/prd/2026-10-20-audit-demo.md@abc1234";

function watchSteps(store: Store, log: string[]): void {
  const session = store.session;
  const started = session.stepStarted.bind(session);
  session.stepStarted = (id, step, key, at) => {
    if (step.startsWith("audit-capture:")) log.push(`capture:${key}`);
    else if (step === "runs") log.push(`stop:${key}`);
    else if (step === "pane-close" || step === "workspace") log.push(`close:${key}`);
    else if (step === "commit") log.push(`commit:${key}`);
    else if (step === "remove") log.push(`remove:${key}`);
    else if (step === "queue-stop") log.push(`queue-stop:${key}`);
    started(id, step, key, at);
  };
}

function readCaptures(store: Store, sessionId: number, prepareSeq: number): CaptureRow[] | undefined {
  const read = (store.session as { captures?: (sessionId: number, prepareSeq: number) => CaptureRow[] }).captures;
  if (typeof read !== "function") return undefined;
  return read.call(store.session, sessionId, prepareSeq);
}

function writeCapture(store: Store, row: CaptureRow): boolean {
  const write = (store.session as { capture?: (row: CaptureRow) => void }).capture;
  if (typeof write !== "function") return false;
  write.call(store.session, row);
  return true;
}

function depsFor(now: { value: number }): SessionDeps {
  return {
    mux: { findController: async () => ({ state: "absent" }) },
    queueDriver: { status: () => ({ entries: [] }), resume: async () => {}, stop: async () => {} },
    git,
    clock: { now: () => now.value, sleep: async () => {} },
    startWork: async () => { throw new Error("startWork must not run in wrapup capture tests"); },
  } as SessionDeps;
}

function openReady(world: AuditWorld, now = { value: 1_700_000_000_000 }): { ctx: Ctx; deps: SessionDeps; log: string[]; now: { value: number } } {
  const ctx = world.ctx();
  ctx.now = () => now.value;
  const log: string[] = [];
  watchSteps(world.store, log);
  world.store.session.start({ mainSha: gitExec(world.root, "rev-parse", "HEAD"), startedAt: now.value });
  return { ctx, deps: depsFor(now), log, now };
}

async function prepare(deps: SessionDeps, ctx: Ctx) {
  const prepared = await wrapupPrepare(deps, ctx);
  if ("busy" in prepared) throw new Error("fixture: wrapupPrepare returned busy");
  return prepared;
}

async function finish(deps: SessionDeps, ctx: Ctx, sessionId: number, prepareSeq: number, cursor?: string) {
  const result = await wrapupFinalize(deps, ctx, {
    sessionId, prepareSeq, outcomes: {}, ...(cursor === undefined ? {} : { cursor }),
  });
  if ("busy" in result) throw new Error("fixture: wrapupFinalize returned busy");
  return result;
}

async function summaryBody(deps: SessionDeps, ctx: Ctx, sessionId: number): Promise<{ body?: string; problem?: string }> {
  try {
    const summary = await wrapupSummary(deps, ctx, { sessionId });
    if (!("done" in summary) || !summary.done || !summary.docPath) return { problem: `summary did not finish: ${JSON.stringify(summary)}` };
    return { body: readFileSync(summary.docPath, "utf8") };
  } catch (error) {
    return { problem: `summary threw: ${error instanceof Error ? error.message : String(error)}` };
  }
}

function mustAudit(store: Store, feature: AuditFeature): FeatureAudit {
  const audit = featureAudit(store, feature.ref);
  assert.ok(audit, `fixture: ${feature.ref.key} has no reportable audit`);
  return audit;
}

const CLEANUP = /^(?:stop|close|commit|remove|queue-stop):/;

function captureOrderProblems(log: string[], paths: string[]): string[] {
  const problems: string[] = [];
  const firstCleanup = log.findIndex((entry) => CLEANUP.test(entry));
  for (const path of paths) {
    const at = log.findIndex((entry) => entry === `capture:${path}`);
    if (at < 0) problems.push(`missing capture event for ${path}`);
    else if (firstCleanup >= 0 && at > firstCleanup) problems.push(`capture for ${path} follows a cleanup event`);
  }
  return problems;
}

function sameValue(left: unknown, right: unknown): boolean {
  try { assert.deepEqual(left, right); return true; }
  catch { return false; }
}

function rowProblems(store: Store, sessionId: number, seq: number, path: string, state: CaptureState, audit?: FeatureAudit): string[] {
  const problems: string[] = [];
  const step = store.session.stepState(sessionId, `audit-capture:${seq}`, path);
  if (step !== "done") problems.push(`${path} capture step is ${step ?? "missing"}`);
  const rows = readCaptures(store, sessionId, seq);
  if (rows === undefined) {
    problems.push(`${path} capture row is unavailable`);
    return problems;
  }
  const row = rows.find((item) => item.path === path);
  if (!row) problems.push(`${path} has no capture row`);
  else if (row.state !== state) problems.push(`${path} capture state is ${row.state}, expected ${state}`);
  else if (state === "audit") {
    if (row.feature_key !== audit?.feature_key || !row.audit) problems.push(`${path} audit capture is missing its feature key`);
    else if (audit && !sameValue(row.audit, audit)) problems.push(`${path} audit capture does not match the F6 projection`);
  } else if (row.feature_key !== undefined || row.audit !== undefined) {
    problems.push(`${path} ${state} capture includes a feature key or audit`);
  }
  return problems;
}

function h2After(body: string, heading: string): string | undefined {
  const headings = [...body.matchAll(/^## .+$/gm)].map((match) => match[0]);
  return headings[headings.indexOf(heading) + 1];
}

function auditHeadings(body: string): string[] {
  const start = body.indexOf("## Plan-gate audits");
  if (start < 0) return [];
  const section = body.slice(start);
  const next = section.indexOf("\n## ", 1);
  return [...(next < 0 ? section : section.slice(0, next)).matchAll(/^### (.+)$/gm)].map((match) => match[1] ?? "");
}

function featureBlock(body: string, key: string): string {
  const start = body.indexOf(`\n### ${key}\n`);
  if (start < 0) return "";
  const rest = body.slice(start + 1);
  const next = rest.slice(4).search(/\n### /);
  return next < 0 ? rest : rest.slice(0, next + 4);
}

function gateBlock(section: string, stage: string): string {
  const start = section.indexOf(`#### ${stage} `);
  if (start < 0) return "";
  const rest = section.slice(start);
  const next = rest.slice(5).search(/\n#### /);
  return next < 0 ? rest : rest.slice(0, next + 5);
}

test("S1 finalize captures every prepared path before cleanup and the summary keeps the escalated audit after removal", async () => {
  const world = auditWorld();
  try {
    seedComplete(world.store, world.alpha);
    const audit = mustAudit(world.store, world.alpha);
    const path = moveToNamed(world, world.alpha.cwd, world.alpha.ref.branch);
    const { ctx, deps, log } = openReady(world);
    const prepared = await prepare(deps, ctx);
    assert.deepEqual(prepared.worktrees.map((row) => row.path), [path]);
    await finish(deps, ctx, prepared.sessionId, prepared.prepareSeq);
    assert.equal(existsSync(path), false, "fixture: merged worktree was not removed");
    const summary = await summaryBody(deps, ctx, prepared.sessionId);
    const problems = [
      ...captureOrderProblems(log, [path]),
      ...rowProblems(world.store, prepared.sessionId, prepared.prepareSeq, path, "audit", audit),
    ];
    const body = summary.body ?? "";
    if (summary.problem) problems.push(summary.problem);
    if (!body.includes("## Plan-gate audits")) problems.push("summary has no plan-gate section after removal");
    if (!body.includes(`### ${audit.feature_key}`)) problems.push("summary omitted the captured feature heading");
    for (const text of [ESCALATION.author_position, ESCALATION.critic_position, ESCALATION.open_blocking_findings[0]!, ESCALATION.strongest_objection]) {
      if (!body.includes(text)) problems.push(`summary omitted escalated audit text: ${text}`);
    }
    assert.deepEqual(problems, []);
  } finally { world.close(); }
});

function sessionMarkdown(root: string): string[] {
  const dir = join(root, ".maestro", "docs", "sessions");
  return existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".md")).sort() : [];
}

function summaryStepStates(root: string, sessionId: number): string[] {
  const db = new DatabaseSync(join(root, ".maestro", "maestro.db"), { readOnly: true });
  try {
    const rows = db.prepare("SELECT state FROM session_steps WHERE session_id = ? AND step = 'summary'").all(sessionId) as Array<{ state: string }>;
    return rows.map((row) => row.state);
  } finally { db.close(); }
}

test("summary rejects a missing capture and corrupt audit JSON before writing", async () => {
  const world = auditWorld();
  try {
    seedComplete(world.store, world.alpha);
    const path = moveToNamed(world, world.alpha.cwd, world.alpha.ref.branch);
    const { ctx, deps } = openReady(world);
    const prepared = await prepare(deps, ctx);
    assert.deepEqual(prepared.worktrees.map((row) => row.path), [path]);
    await assert.rejects(wrapupSummary(deps, ctx, { sessionId: prepared.sessionId }));
    assert.deepEqual(sessionMarkdown(world.root), []);
    assert.equal(summaryStepStates(world.root, prepared.sessionId).includes("done"), false);

    await finish(deps, ctx, prepared.sessionId, prepared.prepareSeq);
    const db = new DatabaseSync(join(world.root, ".maestro", "maestro.db"));
    try {
      const updated = db.prepare("UPDATE session_audit_captures SET audit_json = ? WHERE session_id = ?").run("{", prepared.sessionId);
      assert.ok(Number(updated.changes) >= 1);
    } finally { db.close(); }
    await assert.rejects(wrapupSummary(deps, ctx, { sessionId: prepared.sessionId }));
    assert.deepEqual(sessionMarkdown(world.root), []);
    assert.equal(summaryStepStates(world.root, prepared.sessionId).includes("done"), false);
  } finally { world.close(); }
});

test("S3 summary gives two feature keys two headings and one heading for duplicate worktrees", async () => {
  const world = auditWorld();
  try {
    seedComplete(world.store, world.alpha);
    seedBeta(world.store, world.beta);
    const alphaAudit = mustAudit(world.store, world.alpha);
    const betaAudit = mustAudit(world.store, world.beta);
    enableTracker(world);
    installGh(world, [issue(42, `${PRD_MARKER} F1`)]);
    const alphaPath = moveToNamed(world, world.alpha.cwd, world.alpha.ref.branch);
    const betaPath = moveToNamed(world, world.beta.cwd, world.beta.ref.branch);
    const linkedPath = addNamed(world, "feat/audit-demo-f1-linked", "#42");
    const { ctx, deps } = openReady(world);
    const prepared = await prepare(deps, ctx);
    assert.deepEqual(prepared.worktrees.map((row) => row.path), [alphaPath, linkedPath, betaPath].sort());
    await finish(deps, ctx, prepared.sessionId, prepared.prepareSeq);
    const summary = await summaryBody(deps, ctx, prepared.sessionId);
    const problems: string[] = [];
    if (summary.problem) problems.push(summary.problem);
    const body = summary.body ?? "";
    const headings = auditHeadings(body);
    if (!sameValue(headings, [alphaAudit.feature_key, betaAudit.feature_key])) problems.push(`live headings were ${headings.join(" | ") || "(none)"}`);
    else {
      const first = featureBlock(body, alphaAudit.feature_key);
      const second = featureBlock(body, betaAudit.feature_key);
      if (!first.includes("Polish wording.")) problems.push("first feature section omitted its own finding");
      if (first.includes("operator follow-through")) problems.push("first feature section contains the second feature's objection");
      if (!second.includes("The rollout depends on operator follow-through.")) problems.push("second feature section omitted its own objection");
      if (second.includes("Polish wording.") || second.includes(ESCALATION.open_blocking_findings[0]!)) problems.push("second feature section contains the first feature's audit");
    }
    const firstFinding = "FIRST-PATH-FINDING";
    const secondFinding = "SECOND-PATH-FINDING";
    const auditFor = (key: string, text: string): FeatureAudit => ({
      feature_key: key,
      gates: [{ stage: "hld", path: "architecture.md", verdict: "approved", rounds: [{ round_number: 1, verdict: "approved", findings: [{ text, blocking: false }] }] }],
    });
    const synthetic = buildSummary(ctx, {
      marker: { startedAt: 1 }, worktrees: [], outcomes: {}, activity: {}, throughput: emptyThroughputReport(),
      capturedAudits: [
        { path: "/repo/z-second", feature_key: alphaAudit.feature_key, state: "audit", audit: auditFor(alphaAudit.feature_key, secondFinding) },
        { path: "/repo/a-first", feature_key: alphaAudit.feature_key, state: "audit", audit: auditFor(alphaAudit.feature_key, firstFinding) },
        { path: "/repo/m-beta", feature_key: betaAudit.feature_key, state: "audit", audit: auditFor(betaAudit.feature_key, "BETA-ONLY-FINDING") },
      ],
    } as never).body;
    const syntheticHeadings = auditHeadings(synthetic);
    if (!sameValue(syntheticHeadings, [alphaAudit.feature_key, betaAudit.feature_key])) problems.push(`first-path headings were ${syntheticHeadings.join(" | ") || "(none)"}`);
    if (!synthetic.includes(firstFinding)) problems.push("summary omitted the first path's finding");
    if (synthetic.includes(secondFinding)) problems.push("summary kept the later duplicate path's finding");
    if (!synthetic.includes("BETA-ONLY-FINDING")) problems.push("summary omitted the second feature key");
    assert.deepEqual(problems, []);
  } finally { world.close(); }
});

test("S4 nonzero and end cursors still capture every prepared path before cleanup", async () => {
  const world = auditWorld();
  try {
    seedComplete(world.store, world.alpha);
    seedBeta(world.store, world.beta);
    const alphaPath = moveToNamed(world, world.alpha.cwd, world.alpha.ref.branch);
    const betaPath = moveToNamed(world, world.beta.cwd, world.beta.ref.branch);
    const alphaAudit = mustAudit(world.store, world.alpha);
    const betaAudit = mustAudit(world.store, world.beta);
    const { ctx, deps, log } = openReady(world);
    const prepared = await prepare(deps, ctx);
    const paths = [alphaPath, betaPath].sort();
    assert.deepEqual(prepared.worktrees.map((row) => row.path), paths);
    await finish(deps, ctx, prepared.sessionId, prepared.prepareSeq, String(paths.length));
    await finish(deps, ctx, prepared.sessionId, prepared.prepareSeq, "1");
    const problems = [
      ...captureOrderProblems(log, paths),
      ...rowProblems(world.store, prepared.sessionId, prepared.prepareSeq, alphaPath, "audit", alphaAudit),
      ...rowProblems(world.store, prepared.sessionId, prepared.prepareSeq, betaPath, "audit", betaAudit),
    ];
    assert.deepEqual(problems, []);
  } finally { world.close(); }
});

test("S4 expiring the clock during capture skips cleanup and retry keeps completed rows", async () => {
  const world = auditWorld();
  try {
    seedComplete(world.store, world.alpha);
    seedBeta(world.store, world.beta);
    const alphaPath = moveToNamed(world, world.alpha.cwd, world.alpha.ref.branch);
    const betaPath = moveToNamed(world, world.beta.cwd, world.beta.ref.branch);
    const { ctx, deps, log, now } = openReady(world);
    const prepared = await prepare(deps, ctx);
    const paths = [alphaPath, betaPath].sort();
    assert.deepEqual(prepared.worktrees.map((row) => row.path), paths);
    const gate = world.store.gateEvents;
    const original = gate.forGate.bind(gate);
    let armed = true;
    gate.forGate = (key, stage, docPath) => {
      if (armed) now.value += 100_000;
      return original(key, stage, docPath);
    };
    const problems: string[] = [];
    let expired: { done: boolean; next?: string; results: Record<string, unknown> } | undefined;
    try { expired = await finish(deps, ctx, prepared.sessionId, prepared.prepareSeq); }
    catch (error) { problems.push(`expiring capture threw: ${error instanceof Error ? error.message : String(error)}`); }
    if (expired?.done !== false) problems.push(`expired capture returned done ${String(expired?.done)}`);
    if (expired?.next !== "0") problems.push(`expired capture next is ${String(expired?.next)}, expected "0"`);
    if (JSON.stringify(expired?.results ?? null) !== "{}") problems.push(`expired capture returned results ${JSON.stringify(expired?.results)}`);
    const cleanup = log.filter((entry) => CLEANUP.test(entry));
    if (cleanup.length) problems.push(`cleanup ran during capture: ${cleanup.join(", ")}`);
    const before = new Map((readCaptures(world.store, prepared.sessionId, prepared.prepareSeq) ?? []).map((row) => [row.path, JSON.stringify(row)]));
    armed = false;
    gateEvent(world.store, world.alpha.ref, {
      stage: "hld", path: world.alpha.hld, type: "round", unique: "fresh-round", at: 50,
      data: {
        round_number: 2, revision_hash: "d".repeat(64), critic_run_id: "critic-1", author_run_id: "author-1",
        findings: [{ text: "FRESH-ROUND-MUST-NOT-REPLACE", blocking: false }], strongest_objection: "fresh",
        outcome: "approve", attempts: [{ run_id: "critic-1", outcome: "complete" }], same_runtime: true,
      },
    });
    try { await finish(deps, ctx, prepared.sessionId, prepared.prepareSeq); }
    catch (error) { problems.push(`retry threw: ${error instanceof Error ? error.message : String(error)}`); }
    const after = readCaptures(world.store, prepared.sessionId, prepared.prepareSeq) ?? [];
    for (const [path, json] of before) {
      const row = after.find((item) => item.path === path);
      if (!row || JSON.stringify(row) !== json) problems.push(`retry replaced the completed capture for ${path}`);
      if (json.includes("FRESH-ROUND-MUST-NOT-REPLACE")) problems.push(`completed row already contained the later round for ${path}`);
    }
    for (const path of paths) {
      const row = after.find((item) => item.path === path);
      const step = world.store.session.stepState(prepared.sessionId, `audit-capture:${prepared.prepareSeq}`, path);
      if (step !== "done" || !row || row.state !== "audit" || !row.audit) problems.push(`retry did not finish the terminal audit capture for ${path}`);
    }
    assert.deepEqual(problems, []);
  } finally { world.close(); }
});

test("S4 a later prepare sequence cannot reuse earlier captures", async () => {
  const world = auditWorld();
  try {
    seedComplete(world.store, world.alpha);
    seedBeta(world.store, world.beta);
    const alphaPath = moveToNamed(world, world.alpha.cwd, world.alpha.ref.branch);
    const betaPath = moveToNamed(world, world.beta.cwd, world.beta.ref.branch);
    diverge(alphaPath);
    diverge(betaPath);
    const { ctx, deps } = openReady(world);
    const first = await prepare(deps, ctx);
    assert.deepEqual(first.worktrees.map((row) => row.path), [alphaPath, betaPath].sort());
    await finish(deps, ctx, first.sessionId, first.prepareSeq);
    const firstSummary = await summaryBody(deps, ctx, first.sessionId);
    world.store.muxState.delete("worktree", betaPath);
    const second = await prepare(deps, ctx);
    assert.deepEqual(second.worktrees.map((row) => row.path), [alphaPath]);
    assert.notEqual(second.prepareSeq, first.prepareSeq);
    await finish(deps, ctx, second.sessionId, second.prepareSeq);
    const secondSummary = await summaryBody(deps, ctx, second.sessionId);
    const problems: string[] = [];
    if (firstSummary.problem) problems.push(firstSummary.problem);
    if (secondSummary.problem) problems.push(secondSummary.problem);
    const firstBody = firstSummary.body ?? "";
    const secondBody = secondSummary.body ?? "";
    if (!firstBody.includes(ESCALATION.open_blocking_findings[0]!) || !firstBody.includes("The rollout depends on operator follow-through.")) {
      problems.push("first prepare summary did not render both feature audits");
    }
    if (!secondBody.includes(ESCALATION.open_blocking_findings[0]!)) problems.push("later prepare summary omitted the remaining feature audit");
    if (secondBody.includes("The rollout depends on operator follow-through.")) problems.push("later prepare summary reused the previous feature audit");
    const oldRows = readCaptures(world.store, first.sessionId, first.prepareSeq);
    const newRows = readCaptures(world.store, second.sessionId, second.prepareSeq);
    const oldPaths = oldRows?.map((row) => row.path);
    const newPaths = newRows?.map((row) => row.path);
    if (!sameValue(oldPaths, [alphaPath, betaPath].sort())) problems.push(`earlier prepare captures were ${oldPaths?.join(", ") ?? "unavailable"}`);
    if (!sameValue(newPaths, [alphaPath])) problems.push(`later prepare captures were ${newPaths?.join(", ") ?? "unavailable"}`);
    assert.deepEqual(problems, []);
  } finally { world.close(); }
});

test("S4 a projection failure aborts finalize before cleanup", async () => {
  const world = auditWorld();
  try {
    seedComplete(world.store, world.alpha);
    const path = moveToNamed(world, world.alpha.cwd, world.alpha.ref.branch);
    const { ctx, deps, log } = openReady(world);
    const prepared = await prepare(deps, ctx);
    assert.deepEqual(prepared.worktrees.map((row) => row.path), [path]);
    world.store.gateEvents.forGate = () => { throw new Error("projection failed"); };
    let thrown: unknown;
    try { await finish(deps, ctx, prepared.sessionId, prepared.prepareSeq); }
    catch (error) { thrown = error; }
    const problems: string[] = [];
    if (!(thrown instanceof Error) || !thrown.message.includes("projection failed")) {
      problems.push(thrown ? `finalize threw ${thrown instanceof Error ? thrown.message : String(thrown)}` : "projection failure did not abort finalize");
    }
    const cleanup = log.filter((entry) => CLEANUP.test(entry));
    if (cleanup.length) problems.push(`cleanup ran after the projection failure: ${cleanup.join(", ")}`);
    assert.deepEqual(problems, []);
  } finally { world.close(); }
});

test("S4 a started capture step reconciles a committed row without projecting again", async () => {
  const world = auditWorld();
  try {
    seedComplete(world.store, world.alpha);
    const audit = mustAudit(world.store, world.alpha);
    const path = moveToNamed(world, world.alpha.cwd, world.alpha.ref.branch);
    const { ctx, deps, now } = openReady(world);
    const prepared = await prepare(deps, ctx);
    assert.deepEqual(prepared.worktrees.map((row) => row.path), [path]);
    const committed: CaptureRow = { sessionId: prepared.sessionId, prepareSeq: prepared.prepareSeq, path, feature_key: audit.feature_key, audit, state: "audit" };
    const wrote = writeCapture(world.store, committed);
    world.store.session.stepStarted(prepared.sessionId, `audit-capture:${prepared.prepareSeq}`, path, now.value);
    let projections = 0;
    world.store.gateEvents.forGate = () => { projections += 1; throw new Error("projection ran during reconcile"); };
    const problems: string[] = [];
    if (!wrote) problems.push("no committed capture row to reconcile");
    try { await finish(deps, ctx, prepared.sessionId, prepared.prepareSeq); }
    catch (error) { problems.push(`reconcile finalize threw: ${error instanceof Error ? error.message : String(error)}`); }
    const step = world.store.session.stepState(prepared.sessionId, `audit-capture:${prepared.prepareSeq}`, path);
    if (step !== "done") problems.push(`reconcile left the capture step ${step ?? "missing"}`);
    if (projections !== 0) problems.push(`reconcile projected again (${projections})`);
    const row = readCaptures(world.store, prepared.sessionId, prepared.prepareSeq)?.find((item) => item.path === path);
    if (wrote && !sameValue(row, committed)) problems.push("reconcile replaced the committed capture row");
    assert.deepEqual(problems, []);
  } finally { world.close(); }
});

test("S5 branch resolution wins, issue fallback is second, and non-feature refs add no prose", async () => {
  const world = auditWorld();
  try {
    seedComplete(world.store, world.alpha);
    seedBeta(world.store, world.beta);
    const alphaAudit = mustAudit(world.store, world.alpha);
    const betaAudit = mustAudit(world.store, world.beta);
    enableTracker(world);
    const prdPath = join(world.root, ".maestro", "docs", "prd", "2026-10-20-audit-demo.md");
    const prd = readFileSync(prdPath, "utf8")
      .replace("| F2 | Beta Gate | E1 | U | | |\n", "| F2 | Beta Gate | E1 | U | | |\n| F3 | Quiet Gate | E1 | U | | |\n")
      .replace("### F2. Beta Gate\n- Given x When y Then z\n", "### F2. Beta Gate\n- Given x When y Then z\n### F3. Quiet Gate\n- Given x When y Then z\n");
    writeFileSync(prdPath, prd);
    const taskDir = join(world.root, ".maestro", "docs", "features", "audit-demo", "T57-observable-check");
    mkdirSync(taskDir, { recursive: true });
    writeFileSync(join(taskDir, "plan.md"), "# Observable check\n");
    commitPaths(world.root, [".maestro/docs/prd/2026-10-20-audit-demo.md", ".maestro/docs/features/audit-demo/T57-observable-check/plan.md"], "refs");
    const gh = installGh(world, [
      issue(42, `${PRD_MARKER} F2`),
      issue(999, `${PRD_MARKER} F2`),
    ]);
    const alphaPath = moveToNamed(world, world.alpha.cwd, world.alpha.ref.branch, "#999");
    appendFileSync(join(alphaPath, ".maestro", "config.yml"), "issue_tracker: {kind: github, repo: o/r}\n");
    writeFileSync(join(alphaPath, "diverge.txt"), "alpha\n");
    commitPaths(alphaPath, [".maestro/config.yml", "diverge.txt"], "diverge");
    const fallbackPath = addNamed(world, "feat/audit-demo-from-issue", "#42");
    diverge(fallbackPath);
    const unresolvedPath = addNamed(world, "feat/audit-demo-unresolved", "#404");
    diverge(unresolvedPath);
    const taskPath = addNamed(world, "feat/audit-demo-t57-observable-check");
    const prdCheckout = addNamed(world, "prd/audit-demo");
    const quietPath = addNamed(world, "feat/audit-demo-f3-quiet-gate");
    const { ctx, deps } = openReady(world);
    const prepared = await prepare(deps, ctx);
    const expectedPaths = [alphaPath, fallbackPath, unresolvedPath, taskPath, prdCheckout, quietPath].sort();
    assert.deepEqual(prepared.worktrees.map((row) => row.path), expectedPaths);
    const quietRef = currentRef(quietPath, "feat/audit-demo-f3-quiet-gate");
    const taskRef = currentRef(taskPath, "feat/audit-demo-t57-observable-check");
    const prdRef = currentRef(prdCheckout, "prd/audit-demo");
    assert.equal(quietRef?.id, "F3", "fixture: quiet branch did not resolve as F3");
    assert.equal(featureAudit(world.store, quietRef!), undefined, "fixture: quiet feature has events");
    assert.equal(taskRef?.kind, "feature", "fixture: task branch did not resolve");
    assert.equal(taskRef?.id, "T57", "fixture: task id was not T57");
    assert.equal(prdRef?.kind, "prd", "fixture: prd branch did not resolve");
    assert.equal(currentRef(fallbackPath, "feat/audit-demo-from-issue"), null, "fixture: fallback branch resolved without an issue");
    assert.equal(currentRef(unresolvedPath, "feat/audit-demo-unresolved"), null, "fixture: unresolved branch resolved without an issue");
    assert.equal(currentRef(alphaPath, world.alpha.ref.branch)?.key, alphaAudit.feature_key, "fixture: alpha branch did not resolve");
    await finish(deps, ctx, prepared.sessionId, prepared.prepareSeq);
    const summary = await summaryBody(deps, ctx, prepared.sessionId);
    const calls = gh.calls().map((call) => call.argv.join(" ")).join("\n");
    const problems = [
      ...rowProblems(world.store, prepared.sessionId, prepared.prepareSeq, alphaPath, "audit", alphaAudit),
      ...rowProblems(world.store, prepared.sessionId, prepared.prepareSeq, fallbackPath, "audit", betaAudit),
      ...rowProblems(world.store, prepared.sessionId, prepared.prepareSeq, unresolvedPath, "resolution-failed"),
      ...rowProblems(world.store, prepared.sessionId, prepared.prepareSeq, taskPath, "none"),
      ...rowProblems(world.store, prepared.sessionId, prepared.prepareSeq, prdCheckout, "none"),
      ...rowProblems(world.store, prepared.sessionId, prepared.prepareSeq, quietPath, "none"),
    ];
    if (!calls.includes("issues/42")) problems.push("issue fallback did not fetch issues/42");
    if (!calls.includes("issues/404")) problems.push("unresolved issue fallback did not fetch issues/404");
    if (calls.includes("issues/999")) problems.push("branch resolution also fetched the decoy issue 999");
    if (summary.problem) problems.push(summary.problem);
    const headings = auditHeadings(summary.body ?? "");
    if (!sameValue(headings, [alphaAudit.feature_key, betaAudit.feature_key])) problems.push(`summary headings were ${headings.join(" | ") || "(none)"}`);
    assert.deepEqual(problems, []);
  } finally { world.close(); }
});

test("S6 plan-gate summary labels stay ordered and untrusted text is one escaped line", async () => {
  const world = auditWorld();
  try {
    seedComplete(world.store, world.alpha);
    const hostile = "line1\nline2 # * _ [ ] ( ) ` < > | \\ end";
    const hostileKey = "key\n# * _ [ ] ( ) ` < > | \\ name";
    gateEvent(world.store, world.alpha.ref, {
      stage: "hld", path: world.alpha.hld, type: "round", unique: "hld-hostile", at: 20,
      data: {
        round_number: 2, revision_hash: "e".repeat(64), critic_run_id: "critic-1", author_run_id: "author-1",
        findings: [{ text: hostile, blocking: false }], strongest_objection: hostile, outcome: "approve",
        attempts: [{ run_id: "critic-1", outcome: "complete" }], same_runtime: false,
      },
    });
    const audit = mustAudit(world.store, world.alpha);
    const projectedText = audit.gates.flatMap((gate) => gate.rounds.flatMap((round) => [round.strongest_objection, ...round.findings.map((finding) => finding.text)]));
    assert.ok(projectedText.includes(hostile), "fixture: hostile text did not survive projection");
    const path = moveToNamed(world, world.alpha.cwd, world.alpha.ref.branch);
    const { ctx, deps } = openReady(world);
    const prepared = await prepare(deps, ctx);
    assert.deepEqual(prepared.worktrees.map((row) => row.path), [path]);
    await finish(deps, ctx, prepared.sessionId, prepared.prepareSeq);
    const summary = await summaryBody(deps, ctx, prepared.sessionId);
    const problems: string[] = [];
    if (summary.problem) problems.push(summary.problem);
    const body = summary.body ?? "";
    if (h2After(body, "## Worktrees") !== "## Plan-gate audits") problems.push(`section after ## Worktrees is ${h2After(body, "## Worktrees") ?? "missing"}`);
    const feature = featureBlock(body, audit.feature_key);
    if (!feature) problems.push("summary omitted the feature heading");
    const gateAt = ["hld", "qa-plan", "plan"].map((stage) => feature.indexOf(`#### ${stage} \u2014`));
    if (gateAt.some((at) => at < 0) || gateAt[0]! > gateAt[1]! || gateAt[1]! > gateAt[2]!) problems.push(`gate order was ${gateAt.join(", ")}`);
    const hld = gateBlock(feature, "hld");
    const qa = gateBlock(feature, "qa-plan");
    const plan = gateBlock(feature, "plan");
    if (!hld.includes("#### hld \u2014 approved")) problems.push("hld heading missing");
    if (!hld.includes("- Round 1: approved; same runtime: no.")) problems.push("hld round label missing");
    if (!hld.includes("  - Finding (non-blocking): Polish wording.")) problems.push("non-blocking finding label missing");
    if (!hld.includes("  - Strongest objection: Wording is imprecise.")) problems.push("hld objection label missing");
    const failedLine = qa.split("\n").find((line) => line.startsWith("- Round "));
    if (failedLine !== "- Round 1: failed.") problems.push(`failed round line is ${failedLine ?? "missing"}`);
    if (qa.includes("same runtime")) problems.push("failed round invented a same-runtime mark");
    if (qa.includes("Strongest objection")) problems.push("failed round invented an objection");
    if (!plan.includes("#### plan \u2014 approved")) problems.push("plan heading missing");
    if (!plan.includes("- Round 1: blocked; same runtime: yes.")) problems.push("plan round 1 label missing");
    if (!plan.includes("  - Blocking finding (correctness): The result is incorrect.")) problems.push("correctness finding label missing");
    if (!plan.includes("- Round 2: blocked; same runtime: no.")) problems.push("plan round 2 label missing");
    if (!plan.includes("  - Blocking finding (untestable_plan): The plan cannot be tested.")) problems.push("untestable finding label missing");
    const lastRound = plan.lastIndexOf("- Round ");
    const human = plan.indexOf("Human verdict: approved");
    const reason = plan.indexOf(`Human reason: ${HUMAN_APPROVED_REASON}`);
    const humanPath = plan.indexOf("Human path: yes");
    const escalation = plan.indexOf(`- Escalation: author position: ${ESCALATION.author_position}; critic position: ${ESCALATION.critic_position}`);
    if (lastRound < 0 || human < lastRound || reason < human || humanPath < reason) problems.push("human verdict, reason, and path are not after the rounds");
    if (lastRound < 0 || escalation < lastRound) problems.push("escalation is not after the rounds");
    if (!plan.includes(`  - Open blocking finding: ${ESCALATION.open_blocking_findings[0]}`)) problems.push("open blocking finding label missing");
    if (!plan.includes(`  - Strongest objection: ${ESCALATION.strongest_objection}`)) problems.push("escalation objection label missing");
    const escaped = escapeAudit(hostile);
    const escapedCount = body.split(escaped).length - 1;
    if (escapedCount < 2) problems.push(`wrapup summary rendered the escaped hostile line ${escapedCount} times`);
    if (body.includes(hostile)) problems.push("wrapup summary kept a raw hostile newline");
    const hostileAudit: FeatureAudit = {
      feature_key: hostileKey,
      gates: [{
        stage: "plan", path: "plan.md", verdict: "approved", human_verdict: "approved", human_reason: hostile, human_path: true,
        escalation: { author_position: hostile, critic_position: hostile, open_blocking_findings: ["visible check"], strongest_objection: hostile },
        rounds: [{ round_number: 1, verdict: "blocked", findings: [{ text: hostile, blocking: true, reason: "correctness" }], strongest_objection: hostile }],
      }],
    };
    const rendered = buildSummary(ctx, {
      marker: { startedAt: 1 }, worktrees: [], outcomes: {}, activity: {}, throughput: emptyThroughputReport(),
      capturedAudits: [{ path: "/repo/hostile", feature_key: hostileKey, state: "audit", audit: hostileAudit }],
    } as never).body;
    if (!rendered.split("\n").includes(`### ${escapeAudit(hostileKey)}`)) problems.push("feature key was not one escaped heading line");
    const renderedCount = rendered.split(escaped).length - 1;
    if (renderedCount < 5) problems.push(`buildSummary rendered the escaped hostile line ${renderedCount} times`);
    if (rendered.includes(hostile) || rendered.includes(hostileKey)) problems.push("buildSummary kept a raw newline in untrusted text");
    assert.deepEqual(problems, []);
  } finally { world.close(); }
});
