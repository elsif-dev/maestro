import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { initRepo } from "./git.ts";
import { tempDir } from "./tmp.ts";

const env = { PATH: process.env.PATH ?? "" };

function commitWithTrace(root: string, tracePath: string): string {
  execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-q", "-m", "init"], {
    env: { ...env, GIT_TRACE2_EVENT: tracePath },
  });
  return readFileSync(tracePath, "utf8");
}

function hasMaintenanceCommand(trace: string): boolean {
  return trace.split("\n").filter(Boolean).some((line) => {
    const event = JSON.parse(line) as { event?: string; name?: string };
    return event.event === "cmd_name" && event.name === "maintenance";
  });
}

function pushWithTrace(work: string, bare: string, tracePath: string): string {
  execFileSync("git", ["-C", work, "push", "--quiet", bare, "HEAD:refs/heads/main"], {
    env: { ...env, GIT_TRACE2_EVENT: tracePath },
  });
  return readFileSync(tracePath, "utf8");
}

test("initRepo disables detached auto maintenance for regular and bare repos", () => {
  const root = tempDir("maestro-git-");
  const control = join(root, "control");
  const configured = join(root, "configured");
  const bare = join(root, "bare.git");
  const controlBare = join(root, "control-bare.git");
  const work = join(root, "work");

  execFileSync("git", ["init", "-q", control]);
  assert.equal(hasMaintenanceCommand(commitWithTrace(control, join(root, "control-trace.jsonl"))), true);

  initRepo(configured);
  assert.equal(hasMaintenanceCommand(commitWithTrace(configured, join(root, "configured-trace.jsonl"))), false);

  initRepo(bare, { bare: true });
  assert.equal(execFileSync("git", ["-C", bare, "config", "maintenance.auto"], { encoding: "utf8" }).trim(), "false");

  execFileSync("git", ["init", "-q", "--bare", controlBare]);
  initRepo(work);
  commitWithTrace(work, join(root, "work-trace.jsonl"));
  assert.equal(hasMaintenanceCommand(pushWithTrace(work, controlBare, join(root, "control-push-trace.jsonl"))), true);
  assert.equal(hasMaintenanceCommand(pushWithTrace(work, bare, join(root, "configured-push-trace.jsonl"))), false);
});
