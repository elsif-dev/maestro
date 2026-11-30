import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { UsageError } from "../../src/dispatch/launch.ts";
import { wait } from "../../src/dispatch/wait.ts";
import { prCreate } from "../../src/pr/create.ts";
import { readPr, writePr } from "../../src/pr/state.ts";
import { startWatch } from "../../src/pr/watch.ts";
import { CONFIG, commitInit, makeProject } from "../helpers/project.ts";
import { fakeGh } from "../helpers/fake-gh.ts";
import { tempDir } from "../helpers/tmp.ts";
import { initRepo } from "../helpers/git.ts";
import { featureAudit } from "../../src/feature/audit.ts";
import { refFor } from "../../src/feature/surface.ts";

const MAIN = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "cli", "main.ts");
const git = (root: string, ...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();

/** A project with a pushed `main`, a fake `gh`, and the feature branch checked out with one commit ahead. */
function fixture(init?: { issue?: string }) {
  const p = makeProject(CONFIG.replace("multiplexer: none\n", "multiplexer: none\nissue_tracker: {kind: github, repo: o/r}\n"));
  writeFileSync(join(p.root, ".gitignore"), "/.maestro/maestro.db*\n/.maestro/runs/\n/bin/\n");
  commitInit(p.root);
  git(p.root, "branch", "-M", "main");

  const originDir = join(p.root, "..", `origin-${Math.random().toString(36).slice(2)}.git`);
  initRepo(originDir, { bare: true });
  git(p.root, "remote", "add", "origin", originDir);
  git(p.root, "push", "-q", "origin", "main");

  git(p.root, "checkout", "-q", "-b", "feat/x");
  const file = join(p.root, "feature.txt");
  execFileSync("node", ["-e", `require('fs').writeFileSync(${JSON.stringify(file)}, 'x')`]);
  commitInit(p.root);

  const gh = fakeGh(tempDir("pr-create-gh-"), {
    issues: init?.issue ? [{ id: 1007, number: 7, title: "t", body: "b", state: "open", labels: [], type: null, html_url: "https://github.com/o/r/issues/7" }] : [],
  });
  const env = p.ctx().env;
  env.PATH = `${dirname(gh.bin)}:${env.PATH}`;

  if (init?.issue) {
    p.ctx().store.muxState.set("worktree", p.root, JSON.stringify({ mux: "none", ref: null, links: [], issue: init.issue }));
  }
  return { p, gh, env };
}

test("creates a PR and pushes the branch", async () => {
  const { p, gh } = fixture();
  const ctx = p.ctx();
  const result = await prCreate(ctx, { cwd: p.root, title: "t", body: "b" });
  assert.equal(result.created, true);
  const ls = execFileSync("git", ["ls-remote", "origin", "feat/x"], { cwd: p.root, encoding: "utf8" });
  assert.ok(ls.includes(result.head));
  const pull = gh.state().pulls?.find((x) => x.number === result.number);
  assert.equal(pull?.base, "main");
});

test("appends Closes and comments on the linked issue", async () => {
  const { p, gh } = fixture({ issue: "#7" });
  const ctx = p.ctx();
  const result = await prCreate(ctx, { cwd: p.root, title: "t", body: "b" });
  assert.equal(result.created, true);
  const pull = gh.state().pulls?.find((x) => x.number === result.number);
  assert.match(pull!.body, /^Closes #7$/m);
  const issue = gh.state().issues.find((i) => i.number === 7);
  assert.deepEqual(issue?.comments, [`PR opened: ${result.url}`]);
});

test("reuse does not duplicate Closes or comment", async () => {
  const { p, gh } = fixture({ issue: "#7" });
  const ctx = p.ctx();
  const first = await prCreate(ctx, { cwd: p.root, title: "t", body: "b" });
  assert.equal(first.created, true);
  const second = await prCreate(ctx, { cwd: p.root, title: "t", body: "b" });
  assert.equal(second.created, false);
  const pull = gh.state().pulls?.find((x) => x.number === second.number);
  assert.equal((pull!.body.match(/Closes #7/g) ?? []).length, 1);
  const issue = gh.state().issues.find((i) => i.number === 7);
  assert.equal(issue?.comments?.length, 1);
});

test("reuse keeps GitHub edits and skips PATCH when the managed body is unchanged", async () => {
  const { p, gh } = fixture({ issue: "#7" });
  const first = await prCreate(p.ctx(), { cwd: p.root, title: "t", body: "b" });
  gh.set({ pulls: gh.state().pulls!.map(pull => pull.number === first.number ? { ...pull, title: "Edited title", body: "Edited body\n\nCloses #7" } : pull) });
  const before = gh.calls().filter(call => call.argv.includes("PATCH")).length;
  const second = await prCreate(p.ctx(), { cwd: p.root, title: "new title", body: "new body" });
  const pull = gh.state().pulls!.find(item => item.number === first.number)!;
  assert.equal(pull.title, "Edited title");
  assert.equal(pull.body, "Edited body\n\nCloses #7");
  assert.equal(gh.calls().filter(call => call.argv.includes("PATCH")).length, before);
  assert.equal(second.number, first.number);
  assert.equal(second.url, `https://github.com/o/r/pull/${first.number}`);
});

test("reuse with replace overwrites title and body", async () => {
  const { p, gh } = fixture({ issue: "#7" });
  const first = await prCreate(p.ctx(), { cwd: p.root, title: "t", body: "b" });
  const result = await prCreate(p.ctx(), { cwd: p.root, title: "new title", body: "new body", replace: true });
  const pull = gh.state().pulls!.find(item => item.number === first.number)!;
  assert.equal(pull.title, "new title");
  assert.equal(pull.body, "new body\n\nCloses #7");
  assert.equal(result.number, first.number);
});

test("reuse never adds a missing Closes line", async () => {
  const { p, gh } = fixture({ issue: "#7" });
  gh.set({ pulls: [{ number: 42, head: "feat/x", base: "main", title: "existing", body: "No closing line", state: "open", merged: false, sha: "existing" }] });
  await prCreate(p.ctx(), { cwd: p.root, title: "new", body: "replacement", replace: true });
  assert.equal(gh.state().pulls![0]!.body, "replacement");
});

test("closes can be suppressed and partial-work refs are matched exactly", async () => {
  for (const [body, closes, expected] of [
    ["body", false, false], ["Refs #7", undefined, false], ["Part of #7", undefined, false], ["Refs #70", undefined, true],
  ] as const) {
    const { p, gh } = fixture({ issue: "#7" });
    await prCreate(p.ctx(), { cwd: p.root, title: "t", body, ...(closes === false ? { closes } : {}) });
    assert.equal(/^Closes #7$/m.test(gh.state().pulls![0]!.body ?? ""), expected, body);
  }
});

test("reuse keeps rounds", async () => {
  const { p } = fixture();
  const ctx = p.ctx();
  const first = await prCreate(ctx, { cwd: p.root, title: "t", body: "b" });
  const prior = readPr(ctx.store, p.root)!;
  writePr(ctx.store, p.root, { ...prior, rounds: 2 });
  const second = await prCreate(ctx, { cwd: p.root, title: "t", body: "b" });
  assert.equal(second.created, false);
  assert.equal(readPr(ctx.store, p.root)?.rounds, 2);
});

test("reuse keeps watched_head and watched_run so a push after a red watch still counts", async () => {
  const { p, gh } = fixture();
  const ctx = p.ctx({ self: [process.execPath, MAIN] });
  const first = await prCreate(ctx, { cwd: p.root, title: "t", body: "b" });

  gh.set({
    pulls: [{ number: first.number, head: "feat/x", base: "main", title: "t", body: "b", state: "open", merged: false, sha: first.head }],
    checks: {
      [first.head]: [[{ name: "build", status: "completed", conclusion: "failure", details_url: null, html_url: "https://github.com/o/r/actions/runs/1/job/789", started_at: "t1" }]],
      basesha: [[]],
    },
    jobLogs: { "789": "Error: boom\n" },
    refs: { main: "basesha" },
  });
  const red = await startWatch(ctx, { cwd: p.root, intervalS: 0.02, appearS: 0.05 });
  assert.equal(JSON.parse(((await wait(ctx, [red.run_id])).reports[0] as { result: string }).result).verdict, "red");
  const watched = readPr(ctx.store, p.root)!;

  execFileSync("node", ["-e", `require('fs').appendFileSync(${JSON.stringify(join(p.root, "feature.txt"))}, 'y')`]);
  commitInit(p.root);
  const second = await prCreate(ctx, { cwd: p.root, title: "t", body: "b" });
  assert.equal(second.created, false);
  assert.equal(readPr(ctx.store, p.root)?.watched_head, first.head, "watched_head survives reuse instead of being dropped");
  assert.equal(readPr(ctx.store, p.root)?.watched_run, watched.watched_run, "watched_run survives reuse instead of being dropped");

  const watch = await startWatch(ctx, { cwd: p.root, intervalS: 0.02, appearS: 0.05 });
  assert.equal(watch.round, 1, "the push after the preserved red watch counts as a fix round");
  await wait(ctx, [watch.run_id]);
});

test("refuses uncommitted changes", async () => {
  const { p } = fixture();
  const ctx = p.ctx();
  execFileSync("node", ["-e", `require('fs').writeFileSync(${JSON.stringify(join(p.root, "dirty.txt"))}, 'x')`]);
  await assert.rejects(prCreate(ctx, { cwd: p.root, title: "t", body: "b" }), /uncommitted changes/);
});

test("refuses no commits ahead", async () => {
  const { p } = fixture();
  const ctx = p.ctx();
  git(p.root, "reset", "-q", "--hard", "origin/main");
  await assert.rejects(prCreate(ctx, { cwd: p.root, title: "t", body: "b" }), /no commits ahead of main/);
});

test("never force-pushes", async () => {
  const { p } = fixture();
  const ctx = p.ctx();
  const first = await prCreate(ctx, { cwd: p.root, title: "t", body: "b" });
  execFileSync("git", ["-C", p.root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--amend", "-q", "-m", "amended"]);
  await assert.rejects(prCreate(ctx, { cwd: p.root, title: "t", body: "b" }), (e: unknown) => e instanceof UsageError && /rejected/.test(e.message));
  const ls = execFileSync("git", ["ls-remote", "origin", "feat/x"], { cwd: p.root, encoding: "utf8" });
  assert.ok(ls.includes(first.head));
});

const GATE_START = "<!-- maestro:agent-approved-gates:start -->";
const GATE_END = "<!-- maestro:agent-approved-gates:end -->";
const STALE = `Caller prose\n\n${GATE_START}\nOld audit\n${GATE_END}\n\nCloses #7`;
const PRD_PATH = ".maestro/docs/prd/2026-11-13-gate-demo.md";
const FEATURE_FOLDER = ".maestro/docs/features/gate-demo/F8-agent-approved-gates";
const FEATURE_BRANCH = "feat/gate-demo-f8-agent-approved-gates";

function gateFixture(options: { branch?: string; issueBody?: string; noIssue?: boolean } = {}) {
  const f = fixture(options.noIssue ? undefined : { issue: "#7" });
  git(f.p.root, "checkout", "-q", "-b", options.branch ?? FEATURE_BRANCH);
  mkdirSync(join(f.p.root, ".maestro", "docs", "prd"), { recursive: true });
  mkdirSync(join(f.p.root, FEATURE_FOLDER), { recursive: true });
  writeFileSync(join(f.p.root, PRD_PATH), `# Gate demo\n**Status:** Approved\n\n## Sub-features\n| Id | Sub-feature | Epic | Serves | Depends on | Issue |\n| --- | --- | --- | --- | --- | --- |\n| F8 | Agent-approved gates | Audit | Users | F2 | #7 |\n\n### F8. Agent-approved gates\n\n- Given a gate, show it.\n`);
  for (const file of ["architecture.md", "qa-plan.md", "plan.md"]) {
    writeFileSync(join(f.p.root, FEATURE_FOLDER, file), `# ${file}\n**Status:** Approved\n`);
  }
  const sha = commitInit(f.p.root);
  if (!options.noIssue) {
    const issues = f.gh.state().issues.map((issue) => ({ ...issue, body: options.issueBody ?? `PRD: ${PRD_PATH}@${sha} F8` }));
    f.gh.set({ issues });
  }
  return f;
}

function seedGate(f: ReturnType<typeof gateFixture>, label = "First finding") {
  const key = "gate-demo/F8-agent-approved-gates";
  const path = `${FEATURE_FOLDER}/architecture.md`;
  f.p.store.gateEvents.appendOnce({ key, stage: "hld", path, version: 1, type: "round",
    unique_key: `round-${label}`, at: Date.now(), data: { round_number: 1, outcome: "approve",
      findings: [{ text: label, blocking: false }], strongest_objection: "Owner unclear", same_runtime: false,
      critic_run_id: "secret-run-id", revision_hash: "a".repeat(64) } });
}

function pullBody(f: ReturnType<typeof gateFixture>): string {
  return f.gh.state().pulls?.at(-1)?.body ?? "";
}

function existingPull(f: ReturnType<typeof gateFixture>): void {
  f.gh.set({ pulls: [{ number: 42, head: git(f.p.root, "symbolic-ref", "--short", "HEAD"), base: "main",
    title: "t", body: STALE, state: "open", merged: false, sha: "existing-sha" }] });
}

function bodyWrites(f: ReturnType<typeof gateFixture>) {
  return f.gh.calls().filter((call) => call.argv.includes("--method") &&
    (call.argv.includes("POST") || call.argv.includes("PATCH")) &&
    call.argv.some((arg) => /^repos\/o\/r\/pulls(?:\/\d+)?$/.test(arg)));
}

test("F8 S1 initial POST contains exactly one marked F6 audit", async () => {
  const f = gateFixture();
  try {
    seedGate(f);
    const ref = await refFor(f.p.root, f.env);
    assert.equal(ref.key, "gate-demo/F8-agent-approved-gates", "fixture resolves to the intended feature");
    assert.equal(featureAudit(f.p.store, ref)?.gates[0]?.rounds[0]?.findings[0]?.text, "First finding");
    await prCreate(f.p.ctx(), { cwd: f.p.root, title: "t", body: "Caller prose\n\nCloses #7" });
    const body = pullBody(f);
    assert.equal(body.split(GATE_START).length - 1, 1);
    assert.equal(body.split(GATE_END).length - 1, 1);
    assert.match(body, /## Agent-approved gates[\s\S]*First finding/);
  } finally { f.p.store.close(); }
});

test("F8 S2 generated section precedes a missing Closes line appended by create", async () => {
  const f = gateFixture();
  try {
    seedGate(f);
    await prCreate(f.p.ctx(), { cwd: f.p.root, title: "t", body: "Caller prose" });
    const body = pullBody(f);
    assert.ok(body.indexOf("Caller prose") < body.indexOf(GATE_START));
    assert.ok(body.indexOf(GATE_END) < body.indexOf("Closes #7"));
    assert.match(body, /Closes #7$/);
  } finally { f.p.store.close(); }
});

test("F8 S3 PATCH refreshes changed audit and preserves caller text", async () => {
  const f = gateFixture();
  try {
    seedGate(f);
    await prCreate(f.p.ctx(), { cwd: f.p.root, title: "t", body: STALE });
    const first = pullBody(f);
    seedGate(f, "Second finding");
    await prCreate(f.p.ctx(), { cwd: f.p.root, title: "t", body: first });
    const second = pullBody(f);
    assert.match(second, /Second finding/);
    assert.ok(second.startsWith(`Caller prose\n\n${GATE_START}\n`));
    assert.ok(second.endsWith(`${GATE_END}\n\nCloses #7`));
    assert.equal(second.split(GATE_START).length - 1, 1);
    assert.ok(bodyWrites(f).some((call) => call.argv.includes("PATCH")));
  } finally { f.p.store.close(); }
});

test("F8 S4 no-record, non-feature, and unresolved branches remove an old section", async () => {
  for (const branch of [FEATURE_BRANCH, "prd/gate-demo", "feat/7-unresolved"]) {
    const f = gateFixture({ branch, noIssue: branch === "feat/7-unresolved" });
    try {
      await prCreate(f.p.ctx(), { cwd: f.p.root, title: "t", body: STALE });
      assert.equal(pullBody(f), "Caller prose\n\nCloses #7", branch);
    } finally { f.p.store.close(); }
  }
});

test("F8 S5 canonical feature avoids tracker lookup; issue-numbered branch uses PRD marker", async () => {
  for (const branch of [FEATURE_BRANCH, "feat/7-agent-approved-gates"]) {
    const f = gateFixture({ branch });
    try {
      seedGate(f, `Finding for ${branch}`);
      existingPull(f);
      if (branch === FEATURE_BRANCH) f.gh.set({ failOnce: { path: "repos/o/r/issues/7", stderr: "tracker unavailable", exit: 1 } });
      await prCreate(f.p.ctx(), { cwd: f.p.root, title: "t", body: "Prose\n\nCloses #7" });
      assert.match(pullBody(f), new RegExp(`Finding for ${branch.replaceAll("/", "\\/")}`));
      const trackerGets = f.gh.calls().filter((call) => call.argv.some((arg) => arg === "repos/o/r/issues/7") && !call.argv.includes("POST"));
      assert.equal(trackerGets.length, branch === FEATURE_BRANCH ? 0 : 1);
    } finally { f.p.store.close(); }
  }
});

test("F8 S6 no marker, missing PRD, and fallback not-found remove stale sections", async () => {
  for (const issueBody of ["An issue number alone", "PRD: .maestro/docs/prd/2099-01-01-absent.md@abc123 F8", `PRD: ${PRD_PATH}@abc123 F99`]) {
    const f = gateFixture({ branch: "feat/7-agent-approved-gates", issueBody });
    try {
      seedGate(f);
      await prCreate(f.p.ctx(), { cwd: f.p.root, title: "t", body: STALE });
      assert.equal(pullBody(f), "Caller prose\n\nCloses #7", issueBody);
    } finally { f.p.store.close(); }
  }
});

test("F8 S7 tracker, store, and corrupt-event errors retain supplied body and emit safe diagnostics", async () => {
  for (const cause of ["tracker", "store", "corrupt"] as const) {
    const f = gateFixture({ branch: cause === "tracker" ? "feat/7-agent-approved-gates" : FEATURE_BRANCH });
    const diagnostics: string[] = [];
    const oldWrite = process.stderr.write;
    try {
      seedGate(f, "PRIVATE FINDING");
      if (cause === "tracker") existingPull(f);
      if (cause === "tracker") f.gh.set({ failOnce: { path: "repos/o/r/issues/7", stderr: "tracker unavailable", exit: 1 } });
      if (cause === "store") f.p.store.gateEvents.forGate = () => { throw new Error("PRIVATE STORE ERROR"); };
      if (cause === "corrupt") f.p.store.gateEvents.appendOnce({ key: "gate-demo/F8-agent-approved-gates", stage: "plan",
        path: `${FEATURE_FOLDER}/plan.md`, version: 1, type: "round", unique_key: "bad-round", at: Date.now(),
        data: { outcome: "unsupported", secret: "PRIVATE EVENT" } });
      process.stderr.write = ((chunk: string | Uint8Array) => { diagnostics.push(String(chunk)); return true; }) as typeof process.stderr.write;
      await prCreate(f.p.ctx(), { cwd: f.p.root, title: "t", body: STALE });
      assert.equal(pullBody(f), STALE, cause);
      assert.ok(diagnostics.length > 0, `${cause} emits a diagnostic`);
      assert.doesNotMatch(diagnostics.join(""), /PRIVATE FINDING|PRIVATE STORE ERROR|PRIVATE EVENT/);
    } finally { process.stderr.write = oldWrite; f.p.store.close(); }
  }
});

test("F8 S7 feature-resolution failure preserves the supplied section", async () => {
  const f = gateFixture();
  const diagnostics: string[] = [];
  const oldWrite = process.stderr.write;
  try {
    const prd = join(f.p.root, PRD_PATH);
    rmSync(prd);
    symlinkSync("absent-prd.md", prd);
    commitInit(f.p.root);
    process.stderr.write = ((chunk: string | Uint8Array) => { diagnostics.push(String(chunk)); return true; }) as typeof process.stderr.write;
    await prCreate(f.p.ctx(), { cwd: f.p.root, title: "t", body: STALE });
    assert.equal(pullBody(f), STALE);
    assert.ok(diagnostics.length > 0);
  } finally { process.stderr.write = oldWrite; f.p.store.close(); }
});

test("F8 S7 unknown audit keeps caller bytes before the existing Closes append", async () => {
  const f = gateFixture();
  try {
    seedGate(f);
    f.p.store.gateEvents.forGate = () => { throw new Error("store unavailable"); };
    const supplied = `Caller prose\n\n${GATE_START}\nOld audit\n${GATE_END}`;
    await prCreate(f.p.ctx(), { cwd: f.p.root, title: "t", body: supplied });
    assert.equal(pullBody(f), `${supplied}\n\nCloses #7`);
  } finally { f.p.store.close(); }
});

test("F8 S8 malformed markers stop POST and PATCH on normal and unknown paths", async () => {
  for (const branch of [FEATURE_BRANCH, "feat/7-agent-approved-gates"]) {
    for (const body of [`${GATE_START}\nmissing end`, `${GATE_END}\n${GATE_START}`, `${GATE_START}\n${GATE_START}\n${GATE_END}`]) {
      for (const update of branch === FEATURE_BRANCH ? [false, true] : [true]) {
        const f = gateFixture({ branch });
        try {
          if (branch === FEATURE_BRANCH) seedGate(f);
          if (update) {
            existingPull(f);
            f.gh.set({ pulls: f.gh.state().pulls!.map(pull => ({ ...pull, body })) });
          }
          if (branch !== FEATURE_BRANCH) {
            f.gh.set({ failOnce: { path: "repos/o/r/issues/7", stderr: "tracker unavailable", exit: 1 } });
          }
          await assert.rejects(prCreate(f.p.ctx(), { cwd: f.p.root, title: "t", body }), /marker|body|section/i);
          assert.equal(bodyWrites(f).length, 0);
        } finally { f.p.store.close(); }
      }
    }
  }
});

test("F8 S7/S8 tracker and store failures validate markers while preserving a valid block", async () => {
  for (const cause of ["tracker", "store"] as const) {
    for (const malformed of [false, true]) {
      const f = gateFixture({ branch: cause === "tracker" ? "feat/7-agent-approved-gates" : FEATURE_BRANCH });
      try {
        if (cause === "tracker") {
          existingPull(f);
          f.gh.set({ failOnce: { path: "repos/o/r/issues/7", stderr: "tracker unavailable", exit: 1 } });
        }
        else {
          seedGate(f);
          f.p.store.gateEvents.forGate = () => { throw new Error("store unavailable"); };
        }
        const body = malformed ? `${GATE_START}\nbroken` : STALE;
        if (malformed && cause === "tracker") f.gh.set({ pulls: f.gh.state().pulls!.map(pull => ({ ...pull, body })) });
        if (malformed) {
          await assert.rejects(prCreate(f.p.ctx(), { cwd: f.p.root, title: "t", body }), /marker|body|section/i);
          assert.equal(bodyWrites(f).length, 0);
        } else {
          await prCreate(f.p.ctx(), { cwd: f.p.root, title: "t", body });
          assert.equal(pullBody(f), body);
          assert.equal(bodyWrites(f).length, cause === "tracker" ? 0 : 1);
        }
      } finally { f.p.store.close(); }
    }
  }
});

test("F8 S10 seeded F2 events project only F6 fields into the PR", async () => {
  const f = gateFixture();
  try {
    seedGate(f);
    await prCreate(f.p.ctx(), { cwd: f.p.root, title: "t", body: "Prose\n\nCloses #7" });
    const body = pullBody(f);
    for (const text of ["HLD", "Round 1", "approved", "First finding", "Owner unclear", "Same runtime: no"]) {
      assert.ok(body.includes(text), `missing ${text}`);
    }
    assert.doesNotMatch(body, /secret-run-id|a{64}/);
  } finally { f.p.store.close(); }
});
