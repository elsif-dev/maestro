import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Writable } from "node:stream";
import { test } from "node:test";
import { fakeGh, type FakeGhIssue } from "../helpers/fake-gh.ts";
import { CONFIG, commitInit, makeProject } from "../helpers/project.ts";
import { main } from "../../src/cli/main.ts";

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
