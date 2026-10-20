import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { mintToken } from "../../src/inbox/tokens.ts";
import { createTree } from "../../src/tasks/tree.ts";
import type { Run } from "../../src/store/store.ts";
import { makeProject, type Project } from "../helpers/project.ts";

const ENTRY = fileURLToPath(new URL("../helpers/worker-mcp-entry.ts", import.meta.url));

function run(id: string, task_tree?: string): Run {
  return { id, role: "worker", requested_tier: "sonnet", label: "l", tags: {}, brief_path: "b",
    checkout: "c", cwd: "c", timeout_s: 3600, deadline_at: Date.now() + 3_600_000,
    created_at: Date.now(), status: "running", task_tree };
}

async function client(p: Project, token: string) {
  const child = spawn(process.execPath, [ENTRY, p.root, token], { cwd: p.root,
    env: p.ctx().env, stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map<number, (response: any) => void>();
  let buffer = "";
  child.stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString();
    for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
      const message = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      pending.get(message.id)?.(message);
    }
  });
  let next = 1;
  const request = (method: string, params: unknown): Promise<any> => new Promise(resolve => {
    const id = next++;
    pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  return {
    call: (name: string, args: unknown) => request("tools/call", { name, arguments: args }),
    close: () => new Promise<void>(resolve => { child.once("exit", () => resolve()); child.stdin.end(); }),
  };
}

function setup() {
  const p = makeProject();
  const { id, keys } = createTree(p.store, { title: "Build", tasks: [
    { key: "own", title: "Owned", children: [{ key: "child", title: "Child" }] },
    { key: "free", title: "Free" },
    { key: "blocked", title: "Blocked", depends_on: ["free"] },
    { key: "other", title: "Other owner" },
  ] }, Date.now(), p.runsDir);
  p.store.insertRun(run("r1", id));
  p.store.insertRun(run("r2", id));
  p.store.tasks.cas(keys.own!, {}, { assignee: "r1", state: "in_progress" });
  p.store.tasks.cas(keys.other!, {}, { assignee: "r2", state: "in_progress" });
  return { p, id, keys, token: mintToken(p.store, "r1", Date.now(), [`tasks:${id}`]) };
}

async function denied(c: Awaited<ReturnType<typeof client>>, name: string, args: unknown, message: string) {
  const response = await c.call(name, args);
  assert.equal(response.result.isError, true, JSON.stringify(response));
  assert.equal(response.result.content[0].text, message);
}

test("task tools show nested readiness and ownership; claim, update and add frame worker text", async () => {
  const { p, id, keys, token } = setup();
  const c = await client(p, token);
  try {
    const initial = (await c.call("tasks", {})).result.structuredContent;
    assert.equal(initial.tree.id, id);
    assert.equal(initial.tasks[0].mine, true);
    assert.equal(initial.tasks[0].children[0].id, keys.child);
    assert.equal(initial.tasks[0].children[0].ready, true);
    assert.equal(initial.tasks[1].ready, true);
    assert.deepEqual(initial.tasks[2].blocked_by, [keys.free]);
    assert.equal(initial.tasks[2].ready, false);
    assert.equal(initial.tasks[3].mine, false);

    const claimed = (await c.call("claim", {})).result.structuredContent.task;
    assert.equal(claimed.id, keys.child);
    assert.equal(claimed.mine, true);
    assert.equal(claimed.state, "in_progress");
    const updated = (await c.call("update_task", { id: keys.child, state: "done", note: "worker note" })).result.structuredContent.task;
    assert.equal(updated.state, "done");
    assert.match(updated.note, /<maestro-message .*kind="task".*>\nworker note\n<\/maestro-message>/);
    const added = (await c.call("add_task", { parent_id: keys.own, title: "worker title", body: "worker body" })).result.structuredContent;
    const tree = (await c.call("tasks", {})).result.structuredContent;
    const newTask = tree.tasks[0].children.find((task: { id: string }) => task.id === added.id);
    assert.equal(newTask.mine, true);
    assert.match(newTask.title, /<maestro-message .*kind="task".*>\nworker title\n<\/maestro-message>/);
    assert.match(newTask.body, /<maestro-message .*kind="task".*>\nworker body\n<\/maestro-message>/);
    assert.equal(tree.tasks[0].children[0].state, "done");
    assert.match(tree.tasks[0].children[0].note, /worker note/);
  } finally { await c.close(); }
});

test("update_task returns the same dependency and child view as tasks", async () => {
  const { p, id, keys, token } = setup();
  p.store.tasks.setDeps(keys.own!, [keys.free!]);
  const c = await client(p, token);
  try {
    const updated = (await c.call("update_task", { id: keys.own, note: "progress" })).result.structuredContent.task;
    const tree = (await c.call("tasks", {})).result.structuredContent;
    assert.equal(tree.tree.id, id);
    assert.deepEqual(updated.blocked_by, [keys.free]);
    assert.equal(updated.children[0].id, keys.child);
    assert.deepEqual(updated.blocked_by, tree.tasks[0].blocked_by);
    assert.deepEqual(updated.children, tree.tasks[0].children);
  } finally { await c.close(); }
});

test("task tools refuse missing scope, foreign task, blocked claim, illegal transition and revoked token", async () => {
  const { p, id, keys, token } = setup();
  const bare = await client(p, mintToken(p.store, "r2", Date.now()));
  try {
    for (const [name, args] of [["tasks", {}], ["claim", {}], ["update_task", { id: keys.other }],
      ["add_task", { parent_id: keys.other, title: "No" }]] as const) {
      await denied(bare, name, args, "tasks: no task tree for this run");
    }
  } finally { await bare.close(); }

  const c = await client(p, token);
  try {
    await denied(c, "update_task", { id: keys.other, state: "done" }, `tasks: task ${keys.other} is not yours`);
    await denied(c, "add_task", { parent_id: keys.other, title: "No" }, `tasks: task ${keys.other} is not yours`);
    await denied(c, "claim", { id: keys.blocked }, `tasks: task ${keys.blocked} is not ready`);
    await denied(c, "update_task", { id: keys.own, state: "cancelled" }, `tasks: cannot move ${keys.own} from in_progress to cancelled`);
    const outside = createTree(p.store, { title: "Outside" }, Date.now(), p.runsDir).id;
    await denied(c, "add_task", { parent_id: keys.own, title: "No", depends_on: [outside] }, `tasks: unknown task ${outside}`);
    p.store.revokeTokens("r1", Date.now());
    await denied(c, "tasks", {}, "inbox: invalid or revoked token");
  } finally { await c.close(); }
});
