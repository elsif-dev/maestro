import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { updateTask } from "../../src/tasks/tree.ts";
import { makeProject, type Project } from "../helpers/project.ts";

const ENTRY = fileURLToPath(new URL("../helpers/mcp-entry.ts", import.meta.url));

async function client(p: Project) {
  const child = spawn(process.execPath, [ENTRY, p.root], {
    cwd: p.root, env: { ...process.env, MCP_TEST_ENV: JSON.stringify(p.ctx().env) },
  });
  let buffer = "";
  let next = 1;
  const pending = new Map<number, (value: any) => void>();
  child.stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString();
    for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
      const message = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      pending.get(message.id)?.(message);
    }
  });
  const request = (method: string, params: unknown): Promise<any> => new Promise(resolve => {
    const id = next++;
    pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  const call = async (name: string, args: unknown) => (await request("tools/call", { name, arguments: args })).result;
  await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  return {
    call,
    close: async () => {
      child.stdin.end();
      await new Promise<void>(resolve => child.once("exit", () => resolve()));
    },
  };
}

test("controller task tools create, edit, list, close, and report task errors", async () => {
  const c = await client(makeProject());
  try {
    const created = (await c.call("task_tree_create", { title: "Goal", issue_ref: "F12", tasks: [
      { key: "first", title: "First" }, { key: "second", title: "Second", depends_on: ["first"] },
    ] })).structuredContent;
    assert.match(created.id, /^tt_/);
    assert.equal(Object.keys(created.keys).length, 2);
    const added = (await c.call("task_add", { tree_id: created.id, parent_id: created.keys.first, title: "Child" })).structuredContent;
    assert.match(added.id, /^t_/);
    const updated = (await c.call("task_update", { id: added.id, state: "done", note: "done" })).structuredContent;
    assert.equal(updated.task.id, added.id);
    assert.equal(updated.task.state, "done");
    const tree = (await c.call("task_tree", { id: created.id })).structuredContent;
    assert.equal(tree.tree.issue_ref, "F12");
    assert.equal(tree.tasks[0].children[0].id, added.id);
    assert.equal(Object.hasOwn(tree.tasks[0], "mine"), false);
    assert.deepEqual(tree.tasks[1].blocked_by, [created.keys.first]);
    assert.ok((await c.call("task_trees", {})).structuredContent.items.some((item: { id: string }) => item.id === created.id));
    const bad = await c.call("task_update", { id: "t_missing", state: "done" });
    assert.equal(bad.isError, true);
    assert.equal(bad.content[0].text, "tasks: unknown task t_missing");
    await c.call("task_tree_close", { id: created.id });
    assert.equal((await c.call("task_tree", { id: created.id })).structuredContent.tree.closed, true);
    assert.equal((await c.call("task_trees", {})).structuredContent.items.some((item: { id: string }) => item.id === created.id), false);
    assert.ok((await c.call("task_trees", { all: true })).structuredContent.items.some((item: { id: string }) => item.id === created.id));
  } finally {
    await c.close();
  }
});

test("controller dispatch binds its optional task and status shows it", async () => {
  const c = await client(makeProject());
  try {
    const tree = (await c.call("task_tree_create", { title: "Goal", tasks: [{ key: "work", title: "Work" }] })).structuredContent;
    const task = tree.keys.work;
    const run = (await c.call("dispatch", { role: "explorer", brief: "Work", task })).structuredContent.run_id;
    assert.deepEqual((await c.call("status", { ids: [run] })).structuredContent.items[0].task, { id: task, state: "in_progress" });
    assert.equal((await c.call("dispatch", { role: "explorer", brief: "Again", task })).isError, true);
    await c.call("stop", { ids: [run] });
    await c.call("wait", { ids: [run], for: 30 });
  } finally {
    await c.close();
  }
});

test("MCP wait preserves nonwaking task events across polling slices and wakes on completion", async () => {
  const p = makeProject();
  p.bin("opencode", { sleep: "forever" });
  const c = await client(p);
  let note: ReturnType<typeof setTimeout> | undefined;
  let done: ReturnType<typeof setTimeout> | undefined;
  try {
    const tree = (await c.call("task_tree_create", { title: "Goal", tasks: [{ key: "work", title: "Work" }] })).structuredContent;
    const task = tree.keys.work as string;
    const run = (await c.call("dispatch", { role: "explorer", brief: "Work", task })).structuredContent.run_id as string;
    note = setTimeout(() => updateTask(p.store, { kind: "worker", runId: run }, task,
      { note: "working" }, Date.now(), p.runsDir), 150);
    done = setTimeout(() => updateTask(p.store, { kind: "worker", runId: run }, task,
      { state: "done" }, Date.now(), p.runsDir), 10_200);
    const started = Date.now();
    const result = (await c.call("wait", { ids: [run], for: 14 })).structuredContent;
    assert.ok(Date.now() - started < 14_000, "completion should wake before the deadline");
    assert.deepEqual(result.tasks.map((event: { kind: string }) => event.kind), ["note", "state", "tree_closed"]);
    assert.deepEqual(result.pending, [run]);
    await c.call("stop", { ids: [run] });
  } finally {
    if (note) clearTimeout(note);
    if (done) clearTimeout(done);
    await c.close();
  }
});
