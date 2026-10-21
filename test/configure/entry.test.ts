import assert from "node:assert/strict";
import { test } from "node:test";
import { Writable } from "node:stream";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { inMainCheckout } from "../../src/configure/surface.ts";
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
