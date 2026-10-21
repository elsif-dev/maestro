import assert from "node:assert/strict";
import { test } from "node:test";
import { Writable } from "node:stream";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { hookLine, inMainCheckout } from "../../src/configure/surface.ts";
import type { Report } from "../../src/configure/check.ts";
import { main } from "../../src/cli/main.ts";
import { makeProject, commitInit } from "../helpers/project.ts";

async function run(cwd: string, args: string[]) {
  let stdout = "";
  let stderr = "";
  const out = new Writable({ write(chunk, _enc, done) { stdout += chunk.toString(); done(); } });
  const err = new Writable({ write(chunk, _enc, done) { stderr += chunk.toString(); done(); } });
  const code = await main(["configure", "check", ...args], { cwd, env: {}, stdout: out, stderr: err });
  return { code, stdout, stderr };
}

test("configure check JSON and hook output", async () => {
  const p = makeProject();
  commitInit(p.root);
  const json = await run(p.root, ["--json"]);
  assert.equal(json.code, 0, json.stderr);
  assert.equal(JSON.parse(json.stdout).file, "AGENTS.md");
  const hook = await run(p.root, ["--hook"]);
  assert.equal(hook.code, 0, hook.stderr);
  const payload = JSON.parse(hook.stdout);
  assert.equal(payload.hookSpecificOutput.hookEventName, "SessionStart");
  assert.match(payload.systemMessage, /maestro:configure/);
  writeFileSync(join(p.root, "AGENTS.md"), JSON.parse(json.stdout).proposed);
  assert.equal((await run(p.root, ["--hook"])).stdout, "");
  assert.equal(inMainCheckout(p.root, p.root), true);
  assert.equal(inMainCheckout(join(p.root, ".maestro"), p.root), true);
  const linked = join(p.root, ".maestro", "worktrees", "linked");
  mkdirSync(linked, { recursive: true });
  writeFileSync(join(linked, ".git"), "gitdir: elsewhere\n");
  assert.equal(inMainCheckout(linked, p.root), false);
  rmSync(linked, { recursive: true });
  execFileSync("git", ["-C", p.root, "worktree", "add", "--detach", linked], { stdio: "ignore" });
  try { assert.deepEqual(await run(linked, ["--hook"]), { code: 0, stdout: "", stderr: "" }); }
  finally { execFileSync("git", ["-C", p.root, "worktree", "remove", "--force", linked], { stdio: "ignore" }); }
  assert.equal(inMainCheckout("/other/worktree", "/main"), false);
  rmSync(join(p.root, ".maestro", "config.yml"));
  assert.deepEqual(await run(p.root, ["--hook"]), { code: 0, stdout: "", stderr: "" });
});

test("hook summary counts added rules and conflicts cleanly", () => {
  const base = { file: "AGENTS.md", block: "outdated", stamp: { v: "0.1.0", h: "deadbeef", rules: [] }, missing: [1, 2, 3].map((i) => ({ id: `${i}`, title: `${i}`, since: "0.2.0" })), conflicts: [{ line: 1, text: "x", rule: "x", suggestion: "x" }] } as Report;
  assert.equal(hookLine(base), "Maestro: AGENTS.md block is outdated (3 rules added since 0.1.0, 1 conflict) — run /maestro:configure.");
  assert.equal(hookLine({ ...base, stamp: null }), "Maestro: AGENTS.md block is outdated (3 rules added since 0.1.0, 1 conflict) — run /maestro:configure.");
  assert.equal(hookLine({ ...base, missing: [], conflicts: [] }), "Maestro: AGENTS.md block is outdated — run /maestro:configure.");
  assert.equal(hookLine({ ...base, missing: [], conflicts: [{ ...base.conflicts[0] }, { ...base.conflicts[0] }] }), "Maestro: AGENTS.md block is outdated (2 conflicts) — run /maestro:configure.");
  assert.equal(hookLine({ ...base, block: "missing", stamp: null, conflicts: [] }), "Maestro: AGENTS.md block is missing (3 rules missing) — run /maestro:configure.");
});
