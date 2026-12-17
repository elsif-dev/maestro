import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { kickoff } from "../../src/session/kickoff.ts";
import { buildDeps, type SessionDeps } from "../../src/session/deps.ts";
import { wrapupPrepare, wrapupFinalize, wrapupSummary } from "../../src/session/wrapup.ts";
import { makeProject, commitInit } from "../helpers/project.ts";
import { git, namedWorktreePath } from "../../src/worktree/worktree.ts";
import type { Store } from "../../src/store/store.ts";
import type { FeatureAudit } from "../../src/feature/gate-audit-events.ts";
import { featureAudit } from "../../src/feature/audit.ts";
import { auditWorld, ESCALATION, seedComplete } from "../helpers/audit-fixture.ts";
import { CONFIG, fakeClock } from "../helpers/project.ts";
import { fakeGh } from "../helpers/fake-gh.ts";
import { writePr } from "../../src/pr/state.ts";

const worktree = (branch: string) => namedWorktreePath("/repo", branch);
const porcelain = (branch: string) => `worktree ${worktree(branch)}\nbranch refs/heads/${branch}\n\n`;

function fixture() {
  const calls: string[] = [];
  const states: Record<string, "live" | "absent" | "unknown"> = {
    [worktree("feat/absent")]: "absent", [worktree("feat/live")]: "live",
    [worktree("feat/unknown")]: "unknown", [worktree("feat/ineligible")]: "absent",
  };
  const records: Record<string, { issue?: string }> = {
    [worktree("feat/absent")]: { issue: "#131" }, [worktree("feat/live")]: {}, [worktree("feat/unknown")]: {},
  };
  let elapsed = 0;
  const ctx: any = { cfg: { mainCheckout: "/repo", baseBranch: "main" }, env: {}, now: () => 100, store: {
    sessionLock: { acquire: () => { calls.push("acquire"); return true; }, release: () => calls.push("release") },
    session: { latest: () => undefined, start: (m: any) => { calls.push(`start:${m.mainSha}`); return 1; } }, muxState: { get: (mux: string, path: string) => mux === "worktree" && records[path] ? JSON.stringify(records[path]) : undefined },
  } };
  const deps: any = { mux: { findController: async ({ cwd }: { cwd: string }) => ({ state: states[cwd] ?? "absent" }) }, queueDriver: { status: () => ({ entries: [] }), resume: async () => calls.push("resume"), stop: async () => {} },
    git: (...args: string[]) => { calls.push(`git:${args.at(-1)}`); return args.includes("--porcelain") ? [`worktree /repo\nbranch refs/heads/main\n\n`, ...["feat/absent", "feat/live", "feat/unknown", "feat/ineligible"].map(branch => porcelain(branch))].join("") : "sha"; },
    clock: { now: () => elapsed, sleep: async () => {} },
    startWork: async (_ctx: unknown, o: { branch: string }) => { calls.push(`open:${o.branch}`); if (deps.expireAfterOpen) elapsed += 90_000; },
  };
  return { ctx, deps, calls };
}

test("kickoff reopens only eligible absent controllers and supplies a pickup prompt", async () => {
  const { ctx, deps } = fixture();
  const result = await kickoff(deps, ctx);
  assert.equal(result.done, true);
  assert.deepEqual(result.reopened.map((x: any) => x.branch), ["feat/absent"]);
  assert.match(result.reopened[0].prompt, /pick up where you left off/i);
  assert.deepEqual(result.skipped.map((x: any) => x.branch), ["feat/live", "feat/unknown", "feat/ineligible"]);
});

test("kickoff resumes the queue only when queued entries exist", async () => {
  const { ctx, deps, calls } = fixture();
  deps.queueDriver.status = () => ({ entries: [{ state: "queued" }] });
  await kickoff(deps, ctx);
  assert.ok(calls.includes("resume"));
});

test("S6 kickoff never resumes the queue driver when features.merge_queue is false, even with queued entries", async () => {
  const { ctx, deps, calls } = fixture();
  ctx.cfg.featureFlags = { merge_queue: false };
  deps.queueDriver.status = () => ({ entries: [{ state: "queued" }] });
  const result: any = await kickoff(deps, ctx);
  assert.ok(!calls.includes("resume"), "resume must not be called while merge_queue is disabled");
  assert.equal(result.done, true);
  assert.equal(result.driver?.state, "disabled", "the kickoff summary must report the driver as disabled (qa-plan S6)");
});

test("S6 kickoff still reopens eligible controllers when features.merge_queue is false", async () => {
  const { ctx, deps } = fixture();
  ctx.cfg.featureFlags = { merge_queue: false };
  const result = await kickoff(deps, ctx);
  assert.deepEqual(result.reopened.map((x: any) => x.branch), ["feat/absent"]);
  assert.deepEqual(result.skipped.map((x: any) => x.branch), ["feat/live", "feat/unknown", "feat/ineligible"]);
});

test("#325: kickoff resumes the queue when a wrap-up stop left an entry in flight", async () => {
  for (const state of ["integrating", "testing", "reviewing", "merging"]) {
    const { ctx, deps, calls } = fixture();
    deps.queueDriver.status = () => ({ entries: [{ state: "merged" }, { state }] });
    await kickoff(deps, ctx);
    assert.ok(calls.includes("resume"), `resume with a ${state} entry`);
  }
  for (const state of ["merged", "bounced", "failed", "dequeued"]) {
    const { ctx, deps, calls } = fixture();
    deps.queueDriver.status = () => ({ entries: [{ state }] });
    await kickoff(deps, ctx);
    assert.ok(!calls.includes("resume"), `no resume with only a ${state} entry`);
  }
});

test("T505 S9: kickoff promotes an awaiting_human_merge row to merged once resumed, when merge_queue is enabled", async () => {
  const p = makeProject(CONFIG + "issue_tracker: {kind: github, repo: o/r}\n");
  commitInit(p.root);
  const fake = fakeGh(join(p.root, "ghbin"), { pulls: [{ number: 9, head: "b9", base: "main", title: "t", body: "", state: "closed", merged: true, sha: "sha", mergeSha: "merge-sha-9" }] });
  const env = { ...p.ctx().env, PATH: `${dirname(fake.bin)}:${p.ctx().env.PATH}` };
  const clock = fakeClock(1_000);
  const ctx = p.ctx({ env, now: clock.now });
  writePr(p.store, p.root, { number: 9, url: "https://github.com/o/r/pull/9", branch: "b9", base: "main", rounds: 0, reruns: {} });
  const entry = p.store.mergeQueue.insert({ pr: 9, branch: "b9", worktree: p.root, report_to: "owner", enqueued_at: 1, state: "awaiting_human_merge", updated_at: 1 });

  const deps: any = {
    mux: { findController: async () => ({ state: "absent" }) },
    queueDriver: { status: () => ({ entries: [p.store.mergeQueue.get(entry.id)!] }), resume: async () => {}, stop: async () => {} },
    git: () => `worktree ${p.root}\nbranch refs/heads/main\n\n`,
    clock: { now: clock.now, sleep: async () => {} },
    startWork: async () => {},
  };

  const result = await kickoff(deps, ctx);
  assert.equal(result.done, true);
  assert.equal(p.store.mergeQueue.get(entry.id)?.state, "merged", "kickoff must call promoteIfMerged on an awaiting_human_merge row");
  assert.equal(p.store.mergeQueue.get(entry.id)?.merge_sha, "merge-sha-9");
});

test("kickoff acquires and releases the repo session lease around each call, including cursor returns", async () => {
  const { ctx, deps, calls } = fixture();
  const result = await kickoff(deps, ctx);
  assert.deepEqual(calls.filter(x => x === "acquire" || x === "release"), ["acquire", "release"]);
  assert.equal(typeof result.done, "boolean");
  if (!result.done) assert.equal(typeof result.next, "string");
});

test("competing kickoff calls on an empty store let only one create a session and reopen", async () => {
  const { ctx, deps } = fixture(); let locked = false; let starts = 0; let opens = 0;
  ctx.store.sessionLock.acquire = () => { if (locked) return false; locked = true; return true; };
  ctx.store.sessionLock.release = () => { locked = false; };
  ctx.store.session.start = () => { starts++; return 1; };
  ctx.store.muxState.get = (mux: string, path: string) => mux === "worktree" && path === worktree("feat/absent") ? JSON.stringify({ issue: "#131" }) : undefined;
  deps.mux.findController = async () => ({ state: "absent" });
  deps.startWork = async () => { opens++; };
  const [a, b] = await Promise.all([kickoff(deps, ctx), kickoff(deps, ctx)]);
  assert.equal([a, b].filter((r: any) => r.busy).length, 1);
  assert.equal(starts, 1); assert.equal(opens, 1);
});

test("kickoff resumes a cursor across more worktrees than one clock budget", async () => {
  const { ctx, deps } = fixture();
  deps.expireAfterOpen = true;
  const first = await kickoff(deps, ctx);
  assert.equal(first.done, false); assert.ok(first.next);
  const second = await kickoff(deps, ctx, { cursor: first.next });
  assert.equal(second.done, true);
});

test("buildDeps leaves tracker and PR client unset for a scratch repo without origin or tracker config", async () => {
  const p = makeProject();
  try {
    execFileSync("git", ["init", p.root]); commitInit(p.root);
    const deps = buildDeps(p.ctx());
    assert.equal(deps.tracker, undefined); assert.equal(deps.prClient, undefined);
    assert.equal((await kickoff(deps, p.ctx())).done, true);
    const prepared = await wrapupPrepare(deps, p.ctx());
    assert.equal((await wrapupFinalize(deps, p.ctx(), { sessionId: prepared.sessionId, prepareSeq: prepared.prepareSeq, outcomes: {} })).done, true);
    const summary = await wrapupSummary(deps, p.ctx(), { sessionId: prepared.sessionId });
    assert.equal(summary.done, true); assert.match(summary.note, /tracker|GitHub/i);
  } finally { p.store.close(); }
});

type CaptureRow = {
  sessionId: number;
  prepareSeq: number;
  path: string;
  feature_key?: string;
  audit?: FeatureAudit;
  state: "audit" | "none" | "resolution-failed";
  reason?: string;
};

function readCaptures(store: Store, sessionId: number, prepareSeq: number): CaptureRow[] | undefined {
  const read = (store.session as { captures?: (sessionId: number, prepareSeq: number) => CaptureRow[] }).captures;
  if (typeof read !== "function") return undefined;
  return read.call(store.session, sessionId, prepareSeq);
}

test("S8 kickoff wrapup chain reads an empty capture list for an empty prepared set", async () => {
  const project = makeProject();
  try {
    commitInit(project.root);
    const ctx = project.ctx();
    const deps = buildDeps(ctx);
    const kicked = await kickoff(deps, ctx);
    assert.equal(kicked.done, true);
    const prepared = await wrapupPrepare(deps, ctx);
    assert.ok(!("busy" in prepared));
    assert.deepEqual(prepared.worktrees, []);
    const finalized = await wrapupFinalize(deps, ctx, { sessionId: prepared.sessionId, prepareSeq: prepared.prepareSeq, outcomes: {} });
    assert.equal(finalized.done, true);
    const summary = await wrapupSummary(deps, ctx, { sessionId: prepared.sessionId });
    assert.equal(summary.done, true);
    assert.ok(summary.docPath);
    const body = readFileSync(summary.docPath, "utf8");
    assert.doesNotMatch(body, /Plan-gate audits/);
    assert.deepEqual(readCaptures(project.store, prepared.sessionId, prepared.prepareSeq), []);
  } finally { project.store.close(); }
});

test("S8 kickoff wrapup chain captures a nonempty prepared set", async () => {
  const world = auditWorld();
  const log: string[] = [];
  const now = { value: 1_700_000_000_000 };
  try {
    seedComplete(world.store, world.alpha);
    const branch = world.alpha.ref.branch;
    const path = namedWorktreePath(world.root, branch);
    mkdirSync(dirname(path), { recursive: true });
    execFileSync("git", ["-C", world.root, "worktree", "remove", "--force", world.alpha.cwd]);
    execFileSync("git", ["-C", world.root, "worktree", "add", "-q", path, branch]);
    world.store.muxState.set("worktree", path, JSON.stringify({}));
    const started = world.store.session.stepStarted.bind(world.store.session);
    world.store.session.stepStarted = (id, step, key, at) => {
      if (step.startsWith("audit-capture:")) log.push(`capture:${key}`);
      else if (step === "runs") log.push(`stop:${key}`);
      else if (step === "pane-close" || step === "workspace") log.push(`close:${key}`);
      else if (step === "commit") log.push(`commit:${key}`);
      else if (step === "remove") log.push(`remove:${key}`);
      started(id, step, key, at);
    };
    const ctx = world.ctx();
    ctx.now = () => now.value;
    const deps = {
      mux: { findController: async () => ({ state: "absent" }) },
      queueDriver: { status: () => ({ entries: [] }), resume: async () => {}, stop: async () => {} },
      git,
      clock: { now: () => now.value, sleep: async () => {} },
      startWork: async () => { log.push("start"); },
    } as SessionDeps;
    const kicked = await kickoff(deps, ctx);
    assert.equal(kicked.done, true);
    assert.ok(kicked.reopened.some((row) => row.branch === branch));
    const prepared = await wrapupPrepare(deps, ctx);
    assert.ok(!("busy" in prepared));
    assert.deepEqual(prepared.worktrees.map((row) => row.path), [path]);
    const finalized = await wrapupFinalize(deps, ctx, { sessionId: prepared.sessionId, prepareSeq: prepared.prepareSeq, outcomes: {} });
    assert.ok(!("busy" in finalized));
    assert.equal(finalized.done, true);
    const summary = await wrapupSummary(deps, ctx, { sessionId: prepared.sessionId });
    assert.equal(summary.done, true);
    assert.ok(summary.docPath);
    const body = readFileSync(summary.docPath, "utf8");
    const audit = featureAudit(world.store, world.alpha.ref);
    const rows = readCaptures(world.store, prepared.sessionId, prepared.prepareSeq);
    const row = rows?.find((item) => item.path === path);
    const captureAt = log.findIndex((entry) => entry === `capture:${path}`);
    const cleanupAt = log.findIndex((entry) => /^(?:stop|close|commit|remove):/.test(entry));
    const problems: string[] = [];
    if (captureAt < 0) problems.push(`missing capture event for ${path}`);
    else if (cleanupAt >= 0 && captureAt > cleanupAt) problems.push("capture follows a cleanup event");
    if (!row || row.state !== "audit" || !row.audit || !audit || JSON.stringify(row.audit) !== JSON.stringify(audit)) {
      problems.push("nonempty kickoff chain has no terminal audit capture");
    }
    if (!body.includes(`### ${world.alpha.ref.key}`) || !body.includes(ESCALATION.open_blocking_findings[0]!)) {
      problems.push("nonempty kickoff summary omitted the escalated audit");
    }
    assert.equal(log.includes("start"), true);
    assert.deepEqual(problems, []);
  } finally { world.close(); }
});
