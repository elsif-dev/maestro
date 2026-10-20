import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Writable } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { main } from "../../src/cli/main.ts";
import { askQuestion } from "../../src/inbox/inbox.ts";
import { updateTask } from "../../src/tasks/tree.ts";
import { fixture, makeProject, type Project } from "../helpers/project.ts";

const MCP_ENTRY = fileURLToPath(new URL("../helpers/mcp-entry.ts", import.meta.url));

async function mcp(p: Project) {
  const child = spawn(process.execPath, [MCP_ENTRY, p.root], {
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
  await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  return {
    call: async (name: string, args: unknown) => (await request("tools/call", { name, arguments: args })).result.structuredContent,
    close: async () => { child.stdin.end(); await new Promise<void>(resolve => child.once("exit", () => resolve())); },
  };
}

async function cli(p: Project, args: string[]) {
  let stdout = "";
  let stderr = "";
  const stream = (save: (value: string) => void) => new Writable({ write(chunk, _encoding, done) { save(chunk.toString()); done(); } });
  const code = await main(args, { cwd: p.root, env: p.ctx().env,
    stdout: stream(value => { stdout += value; }), stderr: stream(value => { stderr += value; }) });
  return { code, stdout, stderr, json: (() => { try { return JSON.parse(stdout); } catch { return undefined; } })() };
}

function normalizeGeneratedIds<T>(value: T): T {
  const ids = new Map<string, string>();
  return JSON.parse(JSON.stringify(value, (_key, item) => {
    if (typeof item !== "string" || !/^(tt|t)_[0-9a-f]{8}$/.test(item)) return item;
    if (!ids.has(item)) ids.set(item, `${item.startsWith("tt_") ? "tt" : "t"}_${ids.size}`);
    return ids.get(item);
  }));
}

function normalizeUpdatedAt<T>(value: T): T {
  return JSON.parse(JSON.stringify(value, (key, item) => key === "updated_at" ? 0 : item));
}

test("task tree new rejects invalid plan items as task usage errors", async () => {
  const p = makeProject();
  for (const [plan, path] of [[[null], "0"], [[{}], "0.title"]] as const) {
    writeFileSync(join(p.root, "invalid.json"), JSON.stringify(plan));
    const result = await cli(p, ["task", "tree", "new", "Goal", "--file", "invalid.json", "--json"]);
    assert.equal(result.code, 2);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, new RegExp(`^maestro: tasks: invalid plan file: ${path.replace(".", "\\.")}: `));
    assert.doesNotMatch(result.stderr, /\n.*\n/);
    assert.deepEqual(p.store.tasks.listTrees({}), []);
  }
});

test("task CLI creates from a plan, shows a checklist, and edits and closes the tree", async () => {
  const p = makeProject();
  writeFileSync(join(p.root, "plan.json"), JSON.stringify([{ key: "first", title: "First" }, { key: "second", title: "Second", depends_on: ["first"] }]));
  const created = await cli(p, ["task", "tree", "new", "Goal", "--issue", "F12", "--file", "plan.json", "--json"]);
  assert.equal(created.code, 0, created.stderr);
  assert.match(created.json.id, /^tt_/);
  const tree = created.json.id;
  const listed = await cli(p, ["task", "tree", "list", "--json"]);
  assert.equal(listed.code, 0, listed.stderr);
  assert.ok(listed.json.items.some((item: { id: string }) => item.id === tree));
  const shown = await cli(p, ["task", "tree", "show", tree]);
  assert.equal(shown.code, 0, shown.stderr);
  assert.ok(shown.stdout.includes(`[ ] ${created.json.keys.first} First`));
  assert.match(shown.stdout, new RegExp(`blocked by ${created.json.keys.first}`));
  const added = await cli(p, ["task", "add", tree, "Child", "--parent", created.json.keys.first, "--body", "Details", "--json"]);
  assert.equal(added.code, 0, added.stderr);
  assert.match(added.json.id, /^t_/);
  const changed = await cli(p, ["task", "update", added.json.id, "--state", "done", "--note", "Finished", "--json"]);
  assert.equal(changed.code, 0, changed.stderr);
  assert.equal(changed.json.task.state, "done");
  const shownJson = await cli(p, ["task", "tree", "show", tree, "--json"]);
  assert.equal(shownJson.json.tasks[0].children[0].id, added.json.id);
  const closed = await cli(p, ["task", "tree", "close", tree, "--json"]);
  assert.deepEqual(closed.json, { id: tree });
  const all = await cli(p, ["task", "tree", "list", "--all", "--json"]);
  assert.ok(all.json.items.some((item: { id: string }) => item.id === tree));
  const bad = await cli(p, ["task", "update", "t_missing", "--state", "done"]);
  assert.equal(bad.code, 2);
  assert.equal(bad.stderr, "maestro: tasks: unknown task t_missing\n");
});

test("task JSON matches controller MCP structured content", async () => {
  const p = makeProject();
  const c = await mcp(p);
  try {
    const tasks = [{ key: "first", title: "First" }, { key: "second", title: "Second", depends_on: ["first"] }];
    writeFileSync(join(p.root, "plan.json"), JSON.stringify(tasks));
    const created = await cli(p, ["task", "tree", "new", "Goal", "--issue", "F12", "--file", "plan.json", "--json"]);
    assert.deepEqual(normalizeGeneratedIds(created.json), normalizeGeneratedIds(await c.call("task_tree_create", { title: "Goal", issue_ref: "F12", tasks })));
    const tree = created.json.id;
    const added = await cli(p, ["task", "add", tree, "Work", "--json"]);
    assert.deepEqual(normalizeGeneratedIds(added.json), normalizeGeneratedIds(await c.call("task_add", { tree_id: tree, title: "Work" })));
    assert.deepEqual((await cli(p, ["task", "tree", "list", "--json"])).json, await c.call("task_trees", {}));
    assert.deepEqual((await cli(p, ["task", "tree", "show", tree, "--json"])).json, await c.call("task_tree", { id: tree }));
    const changed = await cli(p, ["task", "update", added.json.id, "--title", "Revised", "--json"]);
    const mcpChanged = await c.call("task_update", { id: added.json.id, title: "Revised" });
    assert.deepEqual(normalizeUpdatedAt(changed.json), normalizeUpdatedAt(mcpChanged));
    assert.deepEqual((await cli(p, ["task", "tree", "close", tree, "--json"])).json, await c.call("task_tree_close", { id: tree }));
    assert.deepEqual((await cli(p, ["task", "tree", "list", "--all", "--json"])).json, await c.call("task_trees", { all: true }));
  } finally { await c.close(); }
});

test("dispatch --task binds the run; wait exits 5 for task completion and 4 for questions", async () => {
  const p = makeProject();
  const created = await cli(p, ["task", "tree", "new", "Goal", "--json"]);
  const added = await cli(p, ["task", "add", created.json.id, "Work", "--json"]);
  const dispatched = await cli(p, ["dispatch", "explorer", "--brief-text", "Work", "--task", added.json.id, "--detach"]);
  assert.equal(dispatched.code, 0, dispatched.stderr);
  const id = dispatched.json.run_id;
  assert.equal(p.store.getRun(id)?.task_tree, created.json.id);
  updateTask(p.store, { kind: "worker", runId: id }, added.json.id, { state: "done" }, Date.now(), p.runsDir);
  const w = await cli(p, ["wait", id, "--for", "0"]);
  assert.equal(w.code, 5, w.stderr);
  assert.equal(w.json.tasks[0].to_state, "done");
  const another = await cli(p, ["task", "add", created.json.id, "More", "--json"]);
  // A fresh tree is needed after the first one auto-closes.
  assert.equal(another.code, 2);
  const secondTree = await cli(p, ["task", "tree", "new", "Second", "--json"]);
  const secondTask = await cli(p, ["task", "add", secondTree.json.id, "Work", "--json"]);
  const second = await cli(p, ["dispatch", "explorer", "--brief-text", "Work", "--task", secondTask.json.id, "--detach"]);
  const secondId = second.json.run_id;
  updateTask(p.store, { kind: "worker", runId: secondId }, secondTask.json.id, { state: "done" }, Date.now(), p.runsDir);
  askQuestion(p.store, { kind: "worker", runId: secondId }, "Need input", undefined, Date.now(), p.runsDir);
  const withQuestion = await cli(p, ["wait", secondId, "--for", "0"]);
  assert.equal(withQuestion.code, 4, withQuestion.stderr);
  assert.equal(withQuestion.json.questions.length, 1);
  assert.equal(withQuestion.json.tasks[0].to_state, "done");
});

test("foreground dispatch --task waits through a sibling completion without reporting a question", async () => {
  const p = makeProject();
  p.bin("opencode", { stdout: fixture("opencode", "success"), sleep: 900 });
  const created = await cli(p, ["task", "tree", "new", "Goal", "--json"]);
  const sibling = await cli(p, ["task", "add", created.json.id, "Sibling", "--json"]);
  const work = await cli(p, ["task", "add", created.json.id, "Work", "--json"]);
  const other = await cli(p, ["dispatch", "explorer", "--brief-text", "Sibling", "--task", sibling.json.id, "--detach"]);
  assert.equal(other.code, 0, other.stderr);
  const timer = setTimeout(() => updateTask(p.store, { kind: "worker", runId: other.json.run_id }, sibling.json.id,
    { state: "done" }, Date.now(), p.runsDir), 150);
  try {
    const result = await cli(p, ["dispatch", "explorer", "--brief-text", "Work", "--task", work.json.id]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.json.status, "done");
    assert.equal(result.json.questions, undefined);
  } finally { clearTimeout(timer); }
});
