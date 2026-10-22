import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Writable } from "node:stream";
import { main as cli } from "../../src/cli/main.ts";
import { featureSignoffOpen, featureSignoffSheet } from "../../src/feature/surface.ts";
import { noneMux } from "../../src/mux/none.ts";
import { commitInit, makeProject } from "../helpers/project.ts";

function fixture() {
  const p = makeProject();
  const prd = ".maestro/docs/prd/2026-10-21-demo.md";
  const folder = ".maestro/docs/features/demo/F1-demo-flow";
  mkdirSync(join(p.root, ".maestro/docs/prd"), { recursive: true });
  mkdirSync(join(p.root, folder), { recursive: true });
  writeFileSync(join(p.root, prd), "# Demo\n**Status:** Approved\n\n## Sub-features\n| Id | Sub-feature | Epic | Serves | Depends on | Issue |\n|---|---|---|---|---|---|\n| F1 | Demo flow | E1 | users | | #42 |\n\n### F1. Demo flow\n");
  writeFileSync(join(p.root, folder, "qa-plan.md"), "# QA\n**Status:** Approved\n**Feature:** F1 Demo flow (#42)\n**PRD:** .maestro/docs/prd/2026-10-21-demo.md@abc\n\n## Scenarios\n| Id | Scenario | Source | Mode | User-facing | Test |\n|---|---|---|---|---|---|\n| S1 | Opens | F1.AC1 | manual | y | |\n| S2 | Logs | F1.AC2 | automated | n | test |\n| S3 | Closes | F1.AC3 | manual | y | |\n\n## Sign-off readiness\n| Scenario | URL | Steps | Login | Data |\n|---|---|---|---|---|\n| shared | http://localhost:4000 | Open | none | none |\n");
  writeFileSync(join(p.root, folder, "signoff.md"), "# Sign-off\n**Readiness:** Verified\n\n| Id | Scenario | Mode | User-facing | QA | User | Note |\n|---|---|---|---|---|---|---|\n| S1 | Opens | manual | y | Pass | | |\n| S2 | Logs | automated | n | Fail | | |\n| S3 | Closes | manual | y | Unverified | | |\n");
  commitInit(p.root);
  return p;
}

test("sign-off sheet includes only user-facing scenarios with source and QA", async () => {
  const p = fixture();
  try {
    const sheet = await featureSignoffSheet(p.root, p.ctx().env, "F1");
    assert.match(sheet, /^Sign-off: F1 Demo flow/m);
    assert.match(sheet, /S1  Opens\n  source: F1\.AC1  QA: Pass/);
    assert.match(sheet, /S3  Closes\n  source: F1\.AC3  QA: Unverified/);
    assert.doesNotMatch(sheet, /S2/);
    assert.match(sheet, /Answer in the controller session\.$/);
  } finally { p.store.close(); }
});

test("signoff_open falls back with the sheet and shell-safe command when no tab is available", async () => {
  const p = fixture();
  try {
    const ctx = p.ctx({ mux: noneMux({ store: p.store, runsDir: p.runsDir }), self: ["/path/with space/maestro"] });
    const result = await featureSignoffOpen(ctx, { cwd: p.root, ref: "F1" });
    assert.equal(result.opened, false);
    assert.match(result.sheet, /S1  Opens/);
    assert.equal(result.command, "'/path/with space/maestro' feature signoff-sheet 'F1'; exec \"\${SHELL:-sh}\"");
  } finally { p.store.close(); }
});

test("signoff_open uses the saved worktree workspace", async () => {
  const p = fixture();
  try {
    const calls: unknown[] = [];
    const mux = { ...noneMux({ store: p.store, runsDir: p.runsDir }), name: "herdr" as const,
      openTab: async (o: unknown) => { calls.push(o); return {}; } };
    const ctx = p.ctx({ mux, self: ["maestro"] });
    p.store.muxState.set("worktree", p.root, JSON.stringify({ mux: "herdr", ref: { session: null, workspace: "w1" } }));
    const result = await featureSignoffOpen(ctx, { cwd: p.root, ref: "F1" });
    assert.equal(result.opened, true);
    assert.deepEqual(calls, [{ cwd: p.root, label: "signoff: F1", command: result.command, env: ctx.env,
      workspace: { session: null, workspace: "w1" } }]);
  } finally { p.store.close(); }
});

test("CLI signoff-sheet prints plain sheet text", async () => {
  const p = fixture();
  try {
    let output = "";
    const stdout = new Writable({ write(chunk, _encoding, done) { output += chunk.toString(); done(); } });
    const code = await cli(["feature", "signoff-sheet", "F1"], { cwd: p.root, env: p.ctx().env, stdout, stderr: stdout });
    assert.equal(code, 0);
    assert.match(output, /^Sign-off: F1 Demo flow\n/);
    assert.match(output, /Answer in the controller session\.\n$/);
  } finally { p.store.close(); }
});

test("CLI signoff-open returns fallback details with the none mux", async () => {
  const p = fixture();
  try {
    let output = "";
    const stdout = new Writable({ write(chunk, _encoding, done) { output += chunk.toString(); done(); } });
    const code = await cli(["feature", "signoff-open", "F1"], { cwd: p.root, env: p.ctx().env, stdout, stderr: stdout });
    assert.equal(code, 0);
    const result = JSON.parse(output);
    assert.equal(result.opened, false);
    assert.match(result.sheet, /S1  Opens/);
    assert.match(result.command, /feature signoff-sheet 'F1'; exec/);
  } finally { p.store.close(); }
});
