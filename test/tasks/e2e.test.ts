import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { fakeMcpWorker } from "../helpers/fake-mcp-worker.ts";
import { makeProject, type Project } from "../helpers/project.ts";

const MAIN = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "cli", "main.ts");

function maestro(p: Project, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string; json: any }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MAIN, ...args], { cwd: p.root, env: p.ctx().env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", code => {
      let json: any;
      try { json = JSON.parse(stdout); } catch { json = undefined; }
      resolve({ code, stdout, stderr, json });
    });
    child.stdin.end();
  });
}

test("end to end: a fake worker splits and checks off its task", async () => {
  const p = makeProject();
  fakeMcpWorker(p.binDir, "claude", { tasks: true });
  writeFileSync(join(p.root, "plan.json"), JSON.stringify([
    { key: "first", title: "First task" },
    { key: "second", title: "Second task" },
  ]));

  const created = await maestro(p, ["task", "tree", "new", "Goal", "--file", "plan.json", "--json"]);
  assert.equal(created.code, 0, created.stderr);
  const { id: tree, keys } = created.json;
  const dispatched = await maestro(p, ["dispatch", "ts-writer", "--brief-text", "Split and complete the first task", "--task", keys.first, "--detach"]);
  assert.equal(dispatched.code, 0, dispatched.stderr);

  const doneEvents: Array<{ task_id: string; to_state: string }> = [];
  for (let i = 0; i < 3 && doneEvents.length < 3; i++) {
    const waited = await maestro(p, ["wait", dispatched.json.run_id, "--for", "30"]);
    assert.equal(waited.code, 5, waited.stderr || waited.stdout);
    doneEvents.push(...waited.json.tasks.filter((event: { kind: string; to_state: string }) =>
      event.kind === "state" && event.to_state === "done"));
  }
  assert.equal(doneEvents.length, 3);
  assert.ok(doneEvents.some(event => event.task_id === keys.first));

  const shown = await maestro(p, ["task", "tree", "show", tree]);
  assert.equal(shown.code, 0, shown.stderr);
  assert.match(shown.stdout, new RegExp(`\\[x\\] ${keys.first} First task`));
  assert.match(shown.stdout, /  \[x\] t_[0-9a-f]{8} <maestro-message[^\n]*\nFirst subtask\n/);
  assert.match(shown.stdout, /  \[x\] t_[0-9a-f]{8} <maestro-message[^\n]*\nSecond subtask\n/);
  assert.match(shown.stdout, new RegExp(`\\[ \\] ${keys.second} Second task`));

  const updated = await maestro(p, ["task", "update", keys.second, "--state", "done"]);
  assert.equal(updated.code, 0, updated.stderr);
  const closed = await maestro(p, ["task", "tree", "show", tree]);
  assert.equal(closed.code, 0, closed.stderr);
  assert.match(closed.stdout.split("\n")[0]!, / \[closed\]$/);
});
