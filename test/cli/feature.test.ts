import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { Writable } from "node:stream";
import { test } from "node:test";
import { fakeGh, type FakeGhIssue } from "../helpers/fake-gh.ts";
import { type AuditWorld, type FeatureAudit, auditWorld, expectedComplete, seedComplete, seedCorrupt } from "../helpers/audit-fixture.ts";
import { CONFIG, commitInit, makeProject } from "../helpers/project.ts";
import { main } from "../../src/cli/main.ts";
import { featureStage } from "../../src/feature/surface.ts";
import { gatePath, gateRepo } from "../helpers/gate.ts";
import { setStatus } from "../../src/feature/doc.ts";

const prd = `# Demo\n**Status:** Draft\n\n## Problem\nP\n## Who it serves\nU\n## Outcomes\nO\n## Sub-features\n| Id | Sub-feature | Epic | Serves | Depends on | Issue |\n|---|---|---|---|---|---|\n| F9 | Demo | E1 | U | | |\n## Out of scope\nN\n## Risks and open questions\nR\n### F9. Demo\n- Given x When y Then z\n`;

test("feature CLI surfaces resolve, stage, check, new and signoff as JSON", async () => {
  const p = makeProject();
  writeFileSync(join(p.root, ".maestro/docs-placeholder"), "");
  mkdirSync(join(p.root, ".maestro/docs/prd"), { recursive: true });
  writeFileSync(join(p.root, ".maestro/docs/prd/2026-10-20-demo.md"), prd);
  mkdirSync(join(p.root, ".maestro/docs/features/demo/F9-demo"), { recursive: true });
  writeFileSync(join(p.root, ".maestro/docs/features/demo/F9-demo/qa-plan.md"), "# QA\n**Status:** Draft\n\n## Scenarios\n| Id | Scenario | Source | Mode | User-facing | Test |\n|---|---|---|---|---|---|\n| S1 | Works | F9 | automated | n | test |\n## Risk areas\nNone\n");
  commitInit(p.root);
  const invoke = async (...args: string[]) => {
    let stdout = "", stderr = "";
    const stream = (f: (s: string) => void) => new Writable({ write(c, _e, done) { f(c.toString()); done(); } });
    const code = await main(["feature", ...args], { cwd: p.root, env: { ...p.ctx().env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" }, stdout: stream(s => stdout += s), stderr: stream(s => stderr += s) });
    return { code, stdout: stdout.trim(), stderr };
  };
  try {
    assert.deepEqual(JSON.parse((await invoke("resolve", "F9")).stdout).id, "F9");
    assert.equal(JSON.parse((await invoke("stage", "F9")).stdout).stage, "design");
    const uxStart = await invoke("ux-start", "F9");
    assert.equal(uxStart.code, 0, uxStart.stderr);
    const started = JSON.parse(uxStart.stdout);
    assert.equal(started.feature.key, "demo/F9-demo");
    assert.equal(started.stage, "ux");
    assert.equal(started.created, true);
    assert.equal(new Date(started.startedAt).toISOString(), started.startedAt);
    const repeat = await invoke("ux-start", "F9");
    assert.equal(repeat.code, 0, repeat.stderr);
    assert.equal(JSON.parse(repeat.stdout).created, false);
    assert.equal(JSON.parse(repeat.stdout).startedAt, started.startedAt);
    assert.deepEqual(p.store.gateEvents.forGate("demo/F9-demo", "ux", ".maestro/docs/features/demo/F9-demo/ux.md").map((row) => row.type), ["gate_start"]);
    assert.deepEqual(JSON.parse((await invoke("check", ".maestro/docs/prd/2026-10-20-demo.md")).stdout), { findings: [] });
    const created = await invoke("new", "architecture", "F9");
    assert.equal(JSON.parse(created.stdout).path.endsWith("architecture.md"), true);
    writeFileSync(join(p.root, ".maestro/docs/prd/2026-10-20-broken.md"), "# Broken\n");
    const broken = await invoke("check", ".maestro/docs/prd/2026-10-20-broken.md");
    assert.equal(broken.code, 1);
    assert.ok(JSON.parse(broken.stdout).findings.length);
    const approved = await invoke("approve", ".maestro/docs/prd/2026-10-20-demo.md");
    assert.equal(approved.code, 0, approved.stderr);
    assert.equal(typeof JSON.parse(approved.stdout).commit, "string");
    const signoff = await invoke("signoff", "F9");
    assert.equal(Array.isArray(JSON.parse(signoff.stdout).rows), true);
    const missing = await invoke("resolve", "F88");
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /no F88 in any PRD/);
    assert.equal((await invoke("resolve", "F9", "--bogus")).code, 2);
    assert.equal((await invoke("check", ".maestro/docs/prd/2026-10-20-demo.md", "--bogus")).code, 2);
  } finally { p.store.close(); }
});

const trackerPrd = `# Demo\n**Status:** Draft\n\n## Problem\nP\n## Who it serves\nU\n## Outcomes\nO\n## Sub-features\n| Id | Sub-feature | Epic | Serves | Depends on | Issue |\n|---|---|---|---|---|---|\n| F3 | Workflow | E1 | U | | #42 |\n## Out of scope\nN\n## Risks and open questions\nR\n### F3. Workflow\n- Given x When y Then z\n`;
const issue = (number: number, body: string): FakeGhIssue => ({ id: number + 1000, number, title: "Workflow", body, state: "open", labels: [], type: "feature", html_url: `https://github.com/o/r/issues/${number}` });

test("feature stage and check resolve issue refs through the tracker", async () => {
  const p = makeProject(CONFIG + "issue_tracker: {kind: github, repo: o/r}\n");
  mkdirSync(join(p.root, ".maestro/docs/prd"), { recursive: true });
  writeFileSync(join(p.root, ".maestro/docs/prd/2026-10-20-demo.md"), trackerPrd);
  const sha = commitInit(p.root);
  fakeGh(p.binDir, { issues: [issue(42, `PRD: .maestro/docs/prd/2026-10-20-demo.md@${sha} F3`), issue(57, "A task")] });
  const invoke = async (...args: string[]) => {
    let stdout = "", stderr = "";
    const stream = (f: (s: string) => void) => new Writable({ write(c, _e, done) { f(c.toString()); done(); } });
    const code = await main(["feature", ...args], { cwd: p.root, env: p.ctx().env, stdout: stream(s => stdout += s), stderr: stream(s => stderr += s) });
    return { code, stdout: stdout.trim(), stderr };
  };
  try {
    const stage = await invoke("stage", "T57");
    assert.equal(stage.code, 0, stage.stderr);
    assert.equal(JSON.parse(stage.stdout).stage, "qa-plan");
    const check = await invoke("check", "#42");
    assert.equal(check.code, 0, check.stderr);
    assert.deepEqual(JSON.parse(check.stdout), { findings: [] });
  } finally { p.store.close(); }
});

function withoutAudit<T extends object>(report: T): Omit<T, "audit"> {
  const copy = { ...report } as T & { audit?: unknown };
  delete copy.audit;
  return copy;
}

async function featureCli(world: AuditWorld, cwd: string, args: string[]) {
  let stdout = "";
  let stderr = "";
  const stream = (save: (value: string) => void) => new Writable({ write(chunk, _encoding, done) { save(String(chunk)); done(); } });
  const code = await main(args, {
    cwd, env: world.env,
    stdout: stream((value) => { stdout += value; }),
    stderr: stream((value) => { stderr += value; }),
  });
  let json: unknown;
  try { json = JSON.parse(stdout); } catch { json = undefined; }
  return { code, stdout, stderr, json };
}

test("F6 audit S2 S8 CLI feature stage prints the enriched audit and keeps the stage envelope", async () => {
  const world = auditWorld();
  try {
    seedComplete(world.store, world.alpha);
    const out = await featureCli(world, world.alpha.cwd, ["feature", "stage"]);
    assert.equal(out.code, 0, out.stderr);
    const report = out.json as { ref?: { key?: string }; audit?: FeatureAudit };
    assert.equal(report.ref?.key, world.alpha.ref.key);
    const today = new Date().toISOString().slice(0, 10);
    const direct = await featureStage(world.alpha.cwd, world.env, undefined, today);
    assert.deepEqual(withoutAudit(report), withoutAudit(direct));
    assert.equal(Object.keys(report).at(-1), "audit", "CLI feature stage must append audit last");
    assert.deepEqual(report.audit, expectedComplete(world.alpha));
  } finally { world.close(); }
});

test("F6 audit store failure: CLI feature stage surfaces the audit store error", async () => {
  const world = auditWorld();
  try {
    seedCorrupt(world);
    const out = await featureCli(world, world.alpha.cwd, ["feature", "stage"]);
    assert.equal(out.code, 1, `${out.stderr}${out.stdout}`);
    assert.match(out.stderr, /unsupported gate event version/);
    assert.equal(out.stdout.includes("feature_key"), false, "a store failure must not print a partial audit");
  } finally { world.close(); }
});

test("F12 S4 CLI labels the pre-opt-in action and directs the plan to the person", async () => {
  const p = gateRepo(false);
  try {
    execFileSync("git", ["-C", p.root, "commit", "--amend", "--no-edit", "-q"], {
      env: { ...p.env, GIT_AUTHOR_DATE: "2029-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2029-01-01T00:00:00Z" },
    });
    const config = join(p.root, ".maestro/config.yml");
    writeFileSync(config, readFileSync(config, "utf8").replace("auto_approve: []", "auto_approve: [plan]"));
    execFileSync("git", ["-C", p.root, "add", ".maestro/config.yml"]);
    execFileSync("git", ["-C", p.root, "commit", "-qm", "enable plan gate"], {
      env: { ...p.env, GIT_AUTHOR_DATE: "2030-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2030-01-01T00:00:00Z" },
    });
    let stdout = "", stderr = "";
    const stream = (save: (value: string) => void) => new Writable({ write(chunk, _encoding, done) { save(String(chunk)); done(); } });
    const code = await main(["feature", "gate", gatePath], {
      cwd: p.root, env: p.env, stdout: stream((value) => { stdout += value; }), stderr: stream((value) => { stderr += value; }),
    });
    assert.equal(code, 0, stderr);
    for (const label of ["ACTION: pre_opt_in_ask", "ENTRY REASON: pre-opt-in ask", "READY AT:", "OPTED IN AT:",
      "REVISION HASH:", "CRITIC: not started", "NEXT: show the plan to the person and ask for approval or changes"])
      assert.ok(stdout.includes(label), `CLI output must contain ${label}; got: ${stdout}`);
    assert.equal(p.calls.length, 0);

    let verdictOut = "", verdictErr = "";
    const verdictStream = (save: (value: string) => void) => new Writable({ write(chunk, _encoding, done) { save(String(chunk)); done(); } });
    const verdictCode = await main(["feature", "gate-verdict", gatePath, "--verdict", "changes-requested", "--reason", "X."], {
      cwd: p.root, env: p.env, stdout: verdictStream(value => { verdictOut += value; }), stderr: verdictStream(value => { verdictErr += value; }),
    });
    assert.equal(verdictCode, 0, verdictErr);
    assert.match(verdictOut, /ACTION: human_verdict/);
    assert.match(verdictOut, /PATH: pre-opt-in ask/);
    assert.doesNotMatch(verdictOut, /PATH: human_path/);
  } finally { p.store.close(); }
});

test("F12 already-approved CLI gate reports its no-op result", async () => {
  const p = gateRepo();
  try {
    const file = join(p.root, p.path);
    writeFileSync(file, setStatus(readFileSync(file, "utf8"), "Approved"));
    execFileSync("git", ["-C", p.root, "add", p.path]);
    execFileSync("git", ["-C", p.root, "commit", "-qm", "approve existing plan"]);
    let stdout = "", stderr = "";
    const stream = (save: (value: string) => void) => new Writable({ write(chunk, _encoding, done) { save(String(chunk)); done(); } });
    const code = await main(["feature", "gate", p.path], { cwd: p.root, env: p.env,
      stdout: stream(value => { stdout += value; }), stderr: stream(value => { stderr += value; }) });
    assert.equal(code, 0, stderr);
    assert.deepEqual(stdout.trim().split("\n"), ["ACTION: approved", "STATUS: Approved",
      "RESULT: already approved; no new verdict, audit rewrite, or approval commit"]);
  } finally { p.store.close(); }
});
