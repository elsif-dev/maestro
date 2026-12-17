import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { appendFileSync, chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { clampFor, createServer } from "../../src/mcp/tools.ts";
import { MAIN_FILE } from '../../src/cli/context.ts';
import { netProbe } from '../../src/ports/probe.ts';
import { openPage } from '../../src/serve/open.ts';
import { stopServe } from '../../src/serve/lifecycle.ts';
import { main } from "../../src/cli/main.ts";
import { withCoordination } from "../../src/worktree/coordination.ts";
import { commitInit, CONFIG, fixture, makeProject, type Project } from "../helpers/project.ts";
import { fakeGh } from "../helpers/fake-gh.ts";
import { tempDir } from "../helpers/tmp.ts";
import { initRepo } from "../helpers/git.ts";

const ENTRY = join(dirname(fileURLToPath(import.meta.url)), "..", "helpers", "mcp-entry.ts");

type Msg = { id?: number; method?: string; result?: any; error?: any; params?: any };

class Client {
  child: ChildProcessWithoutNullStreams;
  notes: Msg[] = [];
  private pending = new Map<number, (m: Msg) => void>();
  private nextId = 1;
  constructor(p: Project, stampPath?: string) {
    this.child = spawn(process.execPath, [ENTRY, p.root], {
      cwd: p.root,
      env: { ...process.env, MCP_TEST_ENV: JSON.stringify(p.ctx().env), ...(stampPath ? { MCP_TEST_STAMP_PATH: stampPath } : {}) },
    });
    let buf = "";
    this.child.stdout.on("data", (d: Buffer) => {
      buf += d.toString();
      for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        const m = JSON.parse(line) as Msg;
        if (m.id !== undefined && this.pending.has(m.id)) this.pending.get(m.id)!(m);
        else this.notes.push(m);
      }
    });
  }
  request(method: string, params: unknown): Promise<Msg> {
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }
  async init(): Promise<void> {
    const r = await this.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "0" },
    });
    assert.ok(r.result, JSON.stringify(r));
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  }
  async call(name: string, args: unknown, meta?: unknown): Promise<any> {
    const r = await this.request("tools/call", { name, arguments: args, ...(meta ? { _meta: meta } : {}) });
    assert.ok(r.result, JSON.stringify(r));
    return r.result;
  }
  close(): Promise<void> {
    return new Promise((resolve) => {
      this.child.once("exit", () => resolve());
      this.child.stdin.end();
    });
  }
}

test("clampFor: default 50, cap 110, floor 0", () => {
  assert.equal(clampFor(undefined), 50);
  assert.equal(clampFor(500), 110);
  assert.equal(clampFor(110), 110);
  assert.equal(clampFor(30), 30);
  assert.equal(clampFor(-5), 0);
  assert.equal(clampFor(0), 0);
});

test("MCP tool calls fail after the build stamp changes", async (t) => {
  const dir = tempDir("maestro-mcp-stamp-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "build-stamp.json");
  writeFileSync(path, JSON.stringify({ id: "one" }));
  const c = new Client(makeProject(), path);
  try {
    await c.init();
    assert.equal((await c.call("configure_check", {})).isError, undefined);
    writeFileSync(path, JSON.stringify({ id: "two" }));
    const result = await c.call("configure_check", {});
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Maestro was rebuilt since this MCP server started/);
  } finally { await c.close(); }
});

test("tools/list returns the controller tools", async () => {
  const c = new Client(makeProject());
  try {
    await c.init();
    const r = await c.request("tools/list", {});
    assert.deepEqual(r.result.tools.map((t: { name: string }) => t.name).sort(), [
      "answer", "balance_agents", "bug_report_context", "bug_report_file", "bug_report_search", "configure_check", "costs", "create_worktree", "dispatch", "feature_approve", "feature_check", "feature_finish", "feature_gate", "feature_gate_ask", "feature_gate_verdict", "feature_new", "feature_resolve", "feature_signoff", "feature_stage", "feature_start", "feature_ux_start", "features_list", "inbox", "issue_comment", "issue_create", "issue_detect", "issue_get", "issue_link", "issue_relations", "issue_relink", "issue_search", "issue_setup", "issue_unlink", "issue_update", "merge_queue_dequeue", "merge_queue_enqueue", "merge_queue_next", "merge_queue_resume", "merge_queue_status", "merge_queue_update", "merge_queue_wait", "open_page", "ports", "pr_create", "pr_merge", "pr_rerun", "pr_watch", "remove_worktree", "resume", "send", "session_kickoff", "session_restart", "session_wrapup", "signoff_open", "start_work", "status", "stop", "task_add", "task_tree", "task_tree_close", "task_tree_create", "task_trees", "task_update", "tune", "ux_address", "ux_annotations", "ux_check", "ux_init", "ux_revert", "ux_settle", "ux_snapshot", "ux_versions", "wait", "workspace_clone", "workspace_commit", "workspace_detect", "workspace_validate_docs_home",

    ]);
    const setup = r.result.tools.find((t: { name: string }) => t.name === "issue_setup");
    assert.match(setup.description, /stage:\*/);
    const dispatch = r.result.tools.find((t: { name: string }) => t.name === "dispatch");
    assert.ok(dispatch.inputSchema.properties.test, "dispatch must expose host-side test execution");
    const report = await c.call("configure_check", {});
    assert.equal(report.structuredContent.file, "AGENTS.md");
  } finally {
    await c.close();
  }
});

test("F4 S2 generic dispatch schema and tag stay routine", async () => {
  const p = makeProject();
  const c = new Client(p);
  try {
    await c.init();
    const listed = await c.request("tools/list", {});
    const dispatch = listed.result.tools.find((tool: any) => tool.name === "dispatch");
    assert.ok(dispatch);
    assert.equal("priority" in dispatch.inputSchema.properties, false);
    assert.equal("leasePriority" in dispatch.inputSchema.properties, false);
    const { parseCommand } = await import("../../src/cli/args.ts");
    assert.throws(() => parseCommand("dispatch", ["worker", "--brief-text", "x", "--priority", "1"]), /Unknown option.*priority/i);
    const result = await c.call("dispatch", { role: "explorer", brief: "routine", tags: { queue_child_of: "queue-run" } });
    assert.equal(p.store.getRun(result.structuredContent.run_id)?.lease_priority ?? 0, 0);
  } finally { await c.close(); }
});

test("session MCP tools expose phase, prepare sequence, outcomes, cursor, and kickoff", async () => {
  const c = new Client(makeProject());
  try {
    await c.init();
    const listed = await c.request("tools/list", {});
    const kickoff = listed.result.tools.find((tool: any) => tool.name === "session_kickoff");
    const wrapup = listed.result.tools.find((tool: any) => tool.name === "session_wrapup");
    assert.ok(kickoff); assert.ok(wrapup);
    for (const field of ["phase", "session_id", "prepare_seq", "outcomes", "cursor"])
      assert.ok(wrapup.inputSchema.properties[field], `missing ${field}`);
    assert.ok(kickoff.inputSchema.properties.cursor);
  } finally { await c.close(); }
});

test("session_restart MCP exposes equivalent branch filtering, cursor, and result fields", async () => {
  const c = new Client(makeProject());
  try {
    await c.init();
    const listed = await c.request("tools/list", {});
    const restart = listed.result.tools.find((tool: any) => tool.name === "session_restart");
    assert.ok(restart);
    assert.ok(restart.inputSchema.properties.branches);
    assert.ok(restart.inputSchema.properties.cursor);
    const result = (await c.call("session_restart", { branches: ["feat/a"] })).structuredContent;
    assert.ok(result?.busy === true || typeof result?.done === "boolean");
    if (result?.done === false) assert.ok(result.next);
    for (const field of ["restarted", "skipped", "failed"]) assert.ok(Array.isArray(result[field]));
  } finally { await c.close(); }
});

test("session MCP accepts a safe outcome with a status", async () => {
  const p = makeProject();
  commitInit(p.root);
  const path = join(p.root, ".maestro", "worktrees", "feat-a");
  const id = p.store.session.start({ mainSha: "abc", startedAt: Date.now() });
  const seq = p.store.session.storePrepare(id, [{ path, branch: "feat/a", status: "live" }]);
  const c = new Client(p);
  try {
    await c.init();
    const result = await c.call("session_wrapup", { phase: "finalize", session_id: id, prepare_seq: seq, outcomes: { [path]: { outcome: "safe", status: "review complete" } } });
    assert.equal(result.structuredContent.done, true);
    assert.deepEqual(p.store.session.outcomes(id)[path], { outcome: "safe", status: "review complete" });
  } finally { await c.close(); p.store.close(); }
});

test("session MCP rejects newline and CR in outcome status", async () => {
  const p = makeProject();
  commitInit(p.root);
  const path = join(p.root, ".maestro", "worktrees", "feat-a");
  const id = p.store.session.start({ mainSha: "abc", startedAt: Date.now() });
  const seq = p.store.session.storePrepare(id, [{ path, branch: "feat/a", status: "live" }]);
  const c = new Client(p);
  try {
    await c.init();
    for (const status of ["first\nsecond", "first\rsecond"]) {
      const result = await c.call("session_wrapup", { phase: "finalize", session_id: id, prepare_seq: seq, outcomes: { [path]: { outcome: "safe", status } } });
      assert.match(JSON.stringify(result), /outcome status must be one nonempty line/);
      assert.deepEqual(p.store.session.outcomes(id), {});
    }
  } finally { await c.close(); p.store.close(); }
});

test("session MCP rejects HTML comment tokens in SAFE status", async () => {
  const p = makeProject();
  commitInit(p.root);
  const path = join(p.root, ".maestro", "worktrees", "feat-a");
  const id = p.store.session.start({ mainSha: "abc", startedAt: Date.now() });
  const seq = p.store.session.storePrepare(id, [{ path, branch: "feat/a", status: "live" }]);
  const c = new Client(p);
  try {
    await c.init();
    for (const status of ["ready <!--", "ready -->", `ready <!-- maestro-session:${id} -->`]) {
      const result = await c.call("session_wrapup", { phase: "finalize", session_id: id, prepare_seq: seq, outcomes: { [path]: { outcome: "safe", status } } });
      assert.match(JSON.stringify(result), /outcome status.*HTML comment/i);
      assert.deepEqual(p.store.session.outcomes(id), {});
    }
  } finally { await c.close(); p.store.close(); }
});

test("session MCP kickoff returns the same done/next or busy result shape as the CLI", async () => {
  const p = makeProject();
  commitInit(p.root);
  const c = new Client(p);
  try {
    await c.init();
    const result = await c.call("session_kickoff", {});
    const value = result.structuredContent;
    assert.ok(value?.busy === true || typeof value?.done === "boolean");
    if (value?.done === false) assert.ok(value.next);
  } finally { await c.close(); }
});

test("F6: the public server does not list qa_result", async () => {
  const c = new Client(makeProject());
  try {
    await c.init();
    const r = await c.request("tools/list", {});
    const names = r.result.tools.map((t: { name: string }) => t.name);
    assert.ok(!names.includes("qa_result"), "qa_result belongs only on the worker server (src/mcp/worker.ts), not the public server");
  } finally { await c.close(); }
});

test("tools list includes the five merge_queue tools", async () => {
  const c = new Client(makeProject());
  try {
    await c.init();
    const r = await c.request("tools/list", {});
    const names = r.result.tools.map((t: { name: string }) => t.name);
    assert.deepEqual(
      ["merge_queue_dequeue", "merge_queue_enqueue", "merge_queue_next", "merge_queue_status", "merge_queue_update"].every((n) => names.includes(n)),
      true,
    );
  } finally {
    await c.close();
  }
});

test("S3: queue tools return a disabled result and touch no driver/store state when features.merge_queue is false", async () => {
  const p = makeProject(CONFIG + "features: {merge_queue: false}\n");
  commitInit(p.root);
  const c = new Client(p);
  try {
    await c.init();
    const beforeLock = p.store.mergeQueue.lock();
    assert.equal(beforeLock, undefined, "no driver lock should exist before any disabled call");

    const enqueue = await c.call("merge_queue_enqueue", { report_to: "owner" });
    assert.equal(enqueue.structuredContent?.disabled, true, JSON.stringify(enqueue));
    assert.equal(typeof enqueue.structuredContent?.next_step, "string");
    assert.equal(p.store.mergeQueue.lock(), undefined, "merge_queue_enqueue must not claim the driver lock while disabled");
    assert.deepEqual(p.store.mergeQueue.list({}), [], "merge_queue_enqueue must not insert a queue entry while disabled");

    const status_ = await c.call("merge_queue_status", {});
    assert.equal((status_.structuredContent as { driver?: { state?: string } } | undefined)?.driver?.state, "disabled", JSON.stringify(status_));
    assert.equal(typeof (status_.structuredContent as { driver?: { next_step?: string } } | undefined)?.driver?.next_step, "string");

    const resume = await c.call("merge_queue_resume", {});
    assert.equal(resume.structuredContent?.disabled, true, JSON.stringify(resume));
    assert.equal(typeof resume.structuredContent?.next_step, "string");
    assert.equal(p.store.mergeQueue.lock(), undefined, "merge_queue_resume must not start a driver while disabled");

    const wait = await c.call("merge_queue_wait", { pr: 1 });
    assert.equal(wait.structuredContent?.disabled, true, JSON.stringify(wait));
    assert.equal(typeof wait.structuredContent?.next_step, "string");

    const dequeue = await c.call("merge_queue_dequeue", { pr: 1 });
    assert.equal(dequeue.structuredContent?.disabled, true, JSON.stringify(dequeue));
    assert.equal(typeof dequeue.structuredContent?.next_step, "string");
    assert.equal(p.store.mergeQueue.lock(), undefined, "merge_queue_dequeue must not touch the driver lock while disabled");
  } finally { await c.close(); p.store.close(); }
});

test("S15: features_list tool is registered, takes no required args, and lists merge_queue/auto_merge", async () => {
  const c = new Client(makeProject());
  try {
    await c.init();
    const listed = await c.request("tools/list", {});
    const tool = listed.result.tools.find((t: { name: string }) => t.name === "features_list");
    assert.ok(tool, "features_list tool is not registered");
    assert.deepEqual(Object.keys(tool.inputSchema.properties ?? {}), []);
    const result = await c.call("features_list", {});
    assert.equal(result.isError, undefined, JSON.stringify(result));
    assert.ok(Array.isArray(result.structuredContent?.features), JSON.stringify(result));
    const byName = Object.fromEntries((result.structuredContent.features as { name: string; value: boolean; source: string }[]).map((f) => [f.name, f]));
    assert.deepEqual(byName.merge_queue, { name: "merge_queue", value: true, source: "default" });
    assert.deepEqual(byName.auto_merge, { name: "auto_merge", value: true, source: "default" });
  } finally { await c.close(); }
});

test('open_page tool advertises every target and rejects conflicting targets', async () => {
  const c = new Client(makeProject());
  try {
    await c.init();
    const listed = await c.request('tools/list', {});
    const tool = listed.result.tools.find((item: { name: string }) => item.name === 'open_page');
    assert.ok(tool);
    for (const key of ['path', 'url', 'ref', 'kind']) assert.ok(tool.inputSchema.properties[key], key);
    assert.deepEqual(tool.inputSchema.properties.kind.enum, ['prd', 'architecture', 'ux', 'qa-plan', 'plan', 'signoff', 'mockup']);
    const invalid = await c.call('open_page', { path: 'docs/setup.md', url: 'http://127.0.0.1:65530/' });
    assert.equal(invalid.isError, true);
    assert.equal((await c.call('open_page', { ref: 'shop' })).isError, true);
    assert.equal((await c.call('open_page', { kind: 'ux' })).isError, true);
    assert.equal((await c.call('open_page', { kind: 'mockup', file: 'x.html' })).isError, true);
  } finally { await c.close(); }
});

test('open_page advertises app fields and rejects competing app target selectors', async () => {
  const c = new Client(makeProject());
  try {
    await c.init();
    const listed = await c.request('tools/list', {});
    const tool = listed.result.tools.find((item: { name: string }) => item.name === 'open_page');
    assert.ok(tool);
    for (const key of ['app_service', 'app_port', 'app_path', 'app_slug']) assert.ok(tool.inputSchema.properties[key], key);
    for (const args of [
      { app_service: 'app', app_port: 4000 },
      { app_service: 'app', url: 'http://127.0.0.1:4000/' },
    ]) assert.equal((await c.call('open_page', args)).isError, true);
  } finally { await c.close(); }
});

test('open_page app service and port return the same proxy fields as direct openPage', async (t) => {
  const p = makeProject(CONFIG + '\nservices:\n  app: 5173\n');
  commitInit(p.root);
  const cwd = join(p.root, 'linked');
  execFileSync('git', ['-C', p.root, 'worktree', 'add', '-qb', 'feat/mcp-app-open', cwd]);
  const ctx = p.ctx({ self: [process.execPath, MAIN_FILE], ports: netProbe });
  const calls: string[] = [];
  const opener = async (url: string) => { calls.push(url); return true; };
  const server = createServer(() => ctx, cwd, ctx.env, { opener, hasDisplay: true });
  const [client, transport] = InMemoryTransport.createLinkedPair();
  const pending = new Map<number, (value: any) => void>();
  client.onmessage = (message) => { if ('id' in message) pending.get(Number(message.id))?.(message); };
  await server.connect(transport);
  await client.start();
  t.after(async () => { await client.close(); await stopServe(ctx, { cwd }); p.store.close(); });
  let id = 0;
  const request = (method: string, params: unknown): Promise<any> => new Promise((resolve) => {
    const next = ++id;
    pending.set(next, resolve);
    void client.send({ jsonrpc: '2.0', id: next, method, params });
  });
  assert.ok((await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } })).result);
  await client.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const service = await request('tools/call', { name: 'open_page', arguments: { cwd, app_service: 'app', app_path: '/demo', app_slug: 'mcp-app' } });
  assert.ok(service.result, JSON.stringify(service));
  const direct = await openPage({ ctx, cwd, opener, hasDisplay: true }, { app: { service: 'app', path: '/demo', slug: 'mcp-app' } });
  assert.deepEqual(service.result.structuredContent, direct);
  const proxy = new URL(direct.url).origin;
  assert.equal(direct.url, `${proxy}/demo`);
  assert.equal(direct.via, 'browser');
  const port = ctx.store.ports.list('feat/mcp-app-open').find((row) => row.service === 'app')!.port;
  assert.notEqual(proxy, `http://127.0.0.1:${port}`);
  const explicit = await request('tools/call', { name: 'open_page', arguments: { cwd, app_port: port, app_path: '/demo', app_slug: 'mcp-app' } });
  assert.deepEqual(explicit.result.structuredContent, direct);
  assert.deepEqual(calls, [direct.url, direct.url, direct.url]);
});

test('open_page passes a fake opener through createServer and returns the open result', async (t) => {
  const p = makeProject();
  mkdirSync(join(p.root, '.maestro/docs/prd'), { recursive: true });
  writeFileSync(join(p.root, '.maestro/docs/guide.md'), '# Guide');
  writeFileSync(join(p.root, '.maestro/docs/prd/2026-01-01-shop.md'), '# Shop');
  commitInit(p.root);
  const calls: string[] = [];
  const ctx = p.ctx({ self: [process.execPath, MAIN_FILE], ports: netProbe });
  const server = createServer(() => ctx, p.root, ctx.env, { opener: async (url: string) => { calls.push(url); return true; }, hasDisplay: true });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const pending = new Map<number, (value: any) => void>();
  clientTransport.onmessage = (message) => {
    const id = 'id' in message ? Number(message.id) : -1;
    pending.get(id)?.(message);
  };
  await server.connect(serverTransport);
  await clientTransport.start();
  t.after(async () => { await clientTransport.close(); await stopServe(ctx, { cwd: p.root }); p.store.close(); });
  let id = 0;
  const request = (method: string, params: unknown): Promise<any> => {
    const next = ++id;
    return new Promise((resolve) => { pending.set(next, resolve); void clientTransport.send({ jsonrpc: '2.0', id: next, method, params }); });
  };
  const init = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  assert.ok(init.result);
  await clientTransport.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const result = await request('tools/call', { name: 'open_page', arguments: { url: 'http://127.0.0.1:65530/document' } });
  assert.ok(result.result, JSON.stringify(result));
  assert.deepEqual(result.result.structuredContent, { url: 'http://127.0.0.1:65530/document', opened: true, via: 'browser' });
  const path = await request('tools/call', { name: 'open_page', arguments: { path: '.maestro/docs/guide.md' } });
  assert.match(path.result.structuredContent.url, /\/docs\/guide\.md$/);
  assert.equal(path.result.structuredContent.via, 'browser');
  const ref = await request('tools/call', { name: 'open_page', arguments: { ref: 'shop', kind: 'prd' } });
  assert.match(ref.result.structuredContent.url, /\/docs\/prd\/2026-01-01-shop\.md$/);
  assert.equal(ref.result.structuredContent.via, 'browser');
  assert.deepEqual(calls, ['http://127.0.0.1:65530/document', path.result.structuredContent.url, ref.result.structuredContent.url]);
});

test('open_page resolves a task ref through the tracker, the same key with an omitted ref, and requires ref for ux/mockup', async (t) => {
  const p = makeProject(CONFIG + '\nissue_tracker: {kind: github, repo: o/r}\n');
  const folder = join(p.root, '.maestro/docs/features/tasks/T66-mcp-demo-task');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'plan.md'), '# Plan\n**Status:** Approved\n');
  commitInit(p.root);
  const gh = fakeGh(join(p.root, 'ghbin'), { issues: [{ id: 1066, number: 66, title: 'MCP demo task', body: 'Spec', state: 'open', labels: [], type: 'task', html_url: 'https://github.com/o/r/issues/66' }] });
  const cwd = join(p.root, 'linked');
  execFileSync('git', ['-C', p.root, 'worktree', 'add', '-qb', 'feat/tasks-t66-mcp-demo-task', cwd]);
  const ctx = p.ctx({ self: [process.execPath, MAIN_FILE], ports: netProbe });
  ctx.env.PATH = `${dirname(gh.bin)}:${ctx.env.PATH}`;
  const server = createServer(() => ctx, cwd, ctx.env, { opener: async () => true, hasDisplay: true });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const pending = new Map<number, (value: any) => void>();
  clientTransport.onmessage = (message) => {
    const id = 'id' in message ? Number(message.id) : -1;
    pending.get(id)?.(message);
  };
  await server.connect(serverTransport);
  await clientTransport.start();
  t.after(async () => { await clientTransport.close(); await stopServe(ctx, { cwd }); p.store.close(); });
  let id = 0;
  const request = (method: string, params: unknown): Promise<any> => {
    const next = ++id;
    return new Promise((resolve) => { pending.set(next, resolve); void clientTransport.send({ jsonrpc: '2.0', id: next, method, params }); });
  };
  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  await clientTransport.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const task = await request('tools/call', { name: 'open_page', arguments: { cwd, ref: 'T66', kind: 'plan' } });
  assert.match(task.result.structuredContent.url, /\/docs\/features\/tasks\/T66-mcp-demo-task\/plan\.md$/, JSON.stringify(task));
  const omitted = await request('tools/call', { name: 'open_page', arguments: { cwd, kind: 'plan' } });
  assert.equal(omitted.result.structuredContent.url, task.result.structuredContent.url);
  const ux = await request('tools/call', { name: 'open_page', arguments: { cwd, kind: 'ux' } });
  assert.equal(ux.result.isError, true);
});

test("bug report tools ignore the project's disabled issue tracker", async () => {
  const p = makeProject();
  appendFileSync(join(p.root, ".maestro", "config.yml"), "issue_tracker: {kind: none}\n");
  const gh = fakeGh(join(p.root, "ghbin"), { labels: [{ name: "bug", color: "123456", description: "" }, { name: "severity:2", color: "123456", description: "" }] });
  p.ctx().env.PATH = `${dirname(gh.bin)}:${p.ctx().env.PATH}`;
  const c = new Client(p);
  try {
    await c.init();
    const context = await c.call("bug_report_context", {});
    assert.equal(context.structuredContent.multiplexer, "none");
    const fields = { title: "Crash", summary: "summary", happened: "failed", repro: "step", expected: "works", actual: "fails", severity: 2, severity_reason: "limited" };
    const report = await c.call("bug_report_file", { ...fields, dry_run: true });
    assert.equal(report.structuredContent.repo, "elsif-dev/maestro");
    assert.equal(gh.calls().length, 0);
    const missing = await c.call("bug_report_file", fields);
    assert.equal(missing.structuredContent.previewChanged, true);
    assert.equal(gh.calls().length, 0);
    const filed = await c.call("bug_report_file", { ...fields, confirm_digest: report.structuredContent.digest });
    assert.match(filed.structuredContent.filed, /elsif-dev\/maestro\/issues\/\d+/);
    const search = await c.call("bug_report_search", { text: "Crash" });
    assert.equal(search.isError, undefined);
    assert.equal(search.structuredContent.results[0].title, "Crash");
    assert.match(gh.state().lastSearch ?? "", /repo:elsif-dev\/maestro/);
  } finally { await c.close(); }
});

test("issue relationship tools link, unlink, validate, and create with links", async () => {
  const p = makeProject();
  const issue = (number: number, kind: string) => ({ id: number + 1000, number, title: `issue ${number}`, body: "body", state: "open", labels: [`type:${kind}`], type: null, html_url: `https://github.com/o/r/issues/${number}` });
  const gh = fakeGh(join(p.root, "ghbin"), {
    labels: ["epic", "feature", "task"].map(name => ({ name: `type:${name}`, color: "123456", description: "" })),
    issues: [issue(1, "epic"), issue(2, "feature"), issue(3, "task"), issue(5, "task")], nextNumber: 6,
  });
  appendFileSync(join(p.root, ".maestro", "config.yml"), "issue_tracker: {kind: github, repo: o/r}\n");
  const env = p.ctx().env;
  env.PATH = `${dirname(gh.bin)}:${env.PATH}`;
  const c = new Client(p);
  try {
    await c.init();
    assert.equal((await c.call("issue_link", { ref: "#2" })).isError, true);
    assert.equal((await c.call("issue_link", { ref: "#2", parent: "#1", blocks: "#3" })).isError, true);
    assert.equal((await c.call("issue_relations", { ref: "#2" })).structuredContent.parent, null);
    assert.deepEqual((await c.call("issue_link", { ref: "#2", parent: "#1" })).structuredContent, { ok: true });
    assert.equal((await c.call("issue_relations", { ref: "#2" })).structuredContent.parent.ref, "#1");
    assert.deepEqual((await c.call("issue_link", { ref: "#5", blocks: "#3" })).structuredContent, { ok: true });
    assert.deepEqual((await c.call("issue_unlink", { ref: "#5", blocks: "#3" })).structuredContent, { ok: true });
    assert.deepEqual((await c.call("issue_relations", { ref: "#3" })).structuredContent.blockedBy, []);
    const created = await c.call("issue_create", { kind: "task", title: "new", body: "B", parent: "#2", blocked_by: ["#5"] });
    assert.equal(created.isError, undefined);
    const links = await c.call("issue_relations", { ref: created.structuredContent.ref });
    assert.equal(links.structuredContent.parent.ref, "#2");
    assert.equal(links.structuredContent.blockedBy[0].ref, "#5");
  } finally { await c.close(); }
});

test("issue tools round-trip, missing kind, and unavailable gh", async () => {
  const p = makeProject();
  const gh = fakeGh(join(p.root, "ghbin"));
  const { appendFileSync } = await import("node:fs");
  appendFileSync(join(p.root, ".maestro", "config.yml"), "issue_tracker: {kind: github, repo: o/r}\n");
  const env = p.ctx().env;
  env.PATH = `${dirname(gh.bin)}:${env.PATH}`;
  const c = new Client(p);
  try {
    await c.init();
    const detected = await c.call("issue_detect", {});
    assert.equal(detected.structuredContent.items.length, 4);
    const missing = await c.call("issue_create", { kind: "bug", title: "T", body: "B" });
    assert.equal(missing.isError, true);
    assert.match(missing.content[0].text, /maestro issue setup/);
    const setup = await c.call("issue_setup", {});
    assert.equal(setup.structuredContent.items.length, 4);
    const created = await c.call("issue_create", { kind: "bug", title: "T", body: "B", severity: 2, priority: 1 });
    assert.equal(created.structuredContent.severity, 2);
    assert.equal(created.structuredContent.priority, 1);
    const ref = created.structuredContent.ref;
    const got = await c.call("issue_get", { ref });
    assert.equal(got.structuredContent.severity, 2);
    assert.ok(got.structuredContent.labels.includes("severity:2"));
    const found = await c.call("issue_search", { text: "T" });
    assert.equal(found.structuredContent.items[0].ref, ref);
    const updated = await c.call("issue_update", { ref, severity: null, priority: null, add_labels: ["triage"] });
    assert.equal(updated.structuredContent.severity, null);
    assert.equal(updated.structuredContent.priority, null);
    assert.ok(updated.structuredContent.labels.includes("triage"));
    gh.set({ loggedOut: true });
    const unavailable = await c.call("issue_get", { ref });
    assert.equal(unavailable.isError, true);
    assert.doesNotMatch(unavailable.content[0].text, /Workers use gh's stored login/);
  } finally { await c.close(); }
});

test("issue tools comment and replace assignees", async () => {
  const p = makeProject();
  const gh = fakeGh(join(p.root, "ghbin"), {
    issues: [{ id: 1001, number: 1, title: "T", body: "B", state: "open", labels: [], type: null, html_url: "https://github.com/o/r/issues/1" }],
    nextNumber: 2,
  });
  appendFileSync(join(p.root, ".maestro", "config.yml"), "issue_tracker: {kind: github, repo: o/r}\n");
  const env = p.ctx().env;
  env.PATH = `${dirname(gh.bin)}:${env.PATH}`;
  const c = new Client(p);
  try {
    await c.init();
    const body = "hi `$(x)`\n";
    assert.deepEqual((await c.call("issue_comment", { ref: "#1", body })).structuredContent, { ok: true });
    assert.deepEqual(gh.state().issues[0]?.comments, [body]);
    assert.deepEqual((await c.call("issue_update", { ref: "#1", assignees: ["@me"] })).structuredContent.assignees, ["me"]);
  } finally { await c.close(); }
});

test("ports and create_worktree services work over stdio", async () => {
  const p = makeProject(CONFIG.replace("multiplexer: none\n", "multiplexer: none\nservices:\n  web: 3000\n"));
  commitInit(p.root);
  const c = new Client(p);
  try {
    await c.init();
    const created = await c.call("create_worktree", { branch: "feat/ports-mcp", services: ["api"] });
    assert.equal(typeof created.structuredContent.ports.web, "number");
    assert.equal(typeof created.structuredContent.ports.api, "number");
    const assigned = await c.call("ports", { branch: "feat/ports-mcp", services: ["redis"] });
    assert.equal(assigned.structuredContent.ports.web, created.structuredContent.ports.web);
    assert.equal(typeof assigned.structuredContent.ports.redis, "number");
    const missing = await c.call("ports", { branch: "feat/missing" });
    assert.equal(missing.isError, true);
  } finally { await c.close(); }
});

test("start_work accepts task arguments and guards an empty prompt", async () => {
  const p = makeProject();
  const base = commitInit(p.root);
  const c = new Client(p);
  try {
    await c.init();
    const bad = await c.call("start_work", { branch: "feat/empty", prompt: "" });
    assert.equal(bad.isError, true);
    const out = await c.call("start_work", { branch: "feat/mcp", prompt: "MCP prompt", base, mux: "none", report_to: "main-session" });
    assert.equal(out.isError, undefined);
    assert.equal(out.structuredContent.branch, "feat/mcp");
    assert.equal(out.structuredContent.base, base);
    assert.equal(typeof out.structuredContent.controller.command, "string");
    assert.equal(readFileSync(join(p.runsDir, "start-feat-mcp.prompt.md"), "utf8"), withCoordination("MCP prompt", { reportTo: "main-session" }));
    assert.match(readFileSync(join(p.runsDir, "start-feat-mcp.prompt.md"), "utf8"), /main-session/);
  } finally { await c.close(); }
});

test("start_work accepts issue and issue_labels without branch or prompt", async () => {
  const p = makeProject();
  const gh = fakeGh(join(p.root, "ghbin"), { issues: [{ id: 1009, number: 9, title: "New page", body: "Build it", state: "open", labels: [], type: "Task", html_url: "https://github.com/o/r/issues/9" }] });
  appendFileSync(join(p.root, ".maestro", "config.yml"), "issue_tracker: {kind: github, repo: o/r}\n");
  p.ctx().env.PATH = `${dirname(gh.bin)}:${p.ctx().env.PATH}`;
  commitInit(p.root);
  const c = new Client(p);
  try {
    await c.init();
    const out = await c.call("start_work", { issue: "#9", issue_labels: ["working"], mux: "none" });
    assert.equal(out.isError, undefined);
    assert.equal(out.structuredContent.branch, "task/9-new-page");
    assert.equal(out.structuredContent.issue.claimed, true);
    assert.deepEqual(gh.state().issues[0]?.labels, ["status:in-progress", "working"]);
  } finally { await c.close(); }
});

test("Task 7: MCP inbox/answer/send tools, wait questions, and error exits", async () => {
  const p = makeProject();
  p.bin("opencode", { stdout: fixture("opencode", "success"), sleep: "forever" });
  const c = new Client(p);
  try {
    await c.init();
    const d = await c.call("dispatch", { role: "explorer", brief: "b" });
    const id = d.structuredContent.run_id as string;

    const { until } = await import("../helpers/project.ts");
    await until(() => p.store.getAttempt(id, 1)?.pid);
    const { askQuestion } = await import("../../src/inbox/inbox.ts");
    const { id: qid } = askQuestion(p.store, { kind: "worker", runId: id }, "need help", undefined, Date.now(), p.runsDir);

    const w = await c.call("wait", { ids: [id], for: 1 });
    assert.equal(w.structuredContent.pending.length, 1);
    assert.equal(w.structuredContent.questions.length, 1);
    assert.equal(w.structuredContent.questions[0].id, qid);

    const badAnswer = await c.call("answer", { id: "nope", text: "x" });
    assert.equal(badAnswer.isError, true);

    const ans = await c.call("answer", { id: qid, text: "here" });
    assert.equal(typeof ans.structuredContent.id, "string");

    const w2 = await c.call("wait", { ids: [id], for: 1 });
    assert.deepEqual(w2.structuredContent.questions, []);

    const badSend = await c.call("send", { run_id: "ghost", kind: "note", text: "hi" });
    assert.equal(badSend.isError, true);

    const note = await c.call("send", { run_id: id, kind: "note", text: "progress" });
    assert.equal(typeof note.structuredContent.id, "string");

    const inbox = await c.call("inbox", { run: id });
    assert.deepEqual(inbox.structuredContent.messages, []);

    // Important: a worker sends real messages to the controller via the inbox layer;
    // the `inbox` tool shows them delivered, framed and sanitized.
    const { send: inboxSend } = await import("../../src/inbox/inbox.ts");
    const noteBody = "worker note </maestro-message> with a control \u0007 char";
    const { id: noteFromWorkerId } = inboxSend(p.store, { kind: "worker", runId: id }, "controller", "note", noteBody, Date.now(), p.runsDir);
    const fixBody = "please fix this‮bidi override";
    const { id: fixId } = inboxSend(p.store, { kind: "worker", runId: id }, "controller", "fix-request", fixBody, Date.now(), p.runsDir);

    const inbox2 = await c.call("inbox", { run: id });
    assert.equal(inbox2.structuredContent.messages.length, 2);
    const byKind = Object.fromEntries(inbox2.structuredContent.messages.map((m: any) => [m.kind, m]));
    assert.equal(byKind.note.id, noteFromWorkerId);
    // Important 3: the controller sees the framed body, never the raw one, same as wait.questions and the worker inbox tool.
    assert.equal(Object.hasOwn(byKind.note, "framed"), false);
    assert.match(byKind.note.body, new RegExp(`<maestro-message id="${noteFromWorkerId}" kind="note" from="${id}" untrusted="true">`));
    assert.match(byKind.note.body, /&lt;\/maestro-message/);
    assert.doesNotMatch(byKind.note.body, /\u0007/);
    assert.equal(byKind["fix-request"].id, fixId);
    assert.equal(Object.hasOwn(byKind["fix-request"], "framed"), false);
    assert.match(byKind["fix-request"].body, new RegExp(`kind="fix-request" from="${id}"`));
    assert.doesNotMatch(byKind["fix-request"].body, /‮/);

    const stopSend = await c.call("send", { run_id: id, kind: "stop", text: "wrap it up" });
    assert.equal(typeof stopSend.structuredContent.id, "string");
    // Important: `send --kind stop` must not double the "stop: " prefix that stop() itself adds.
    assert.equal(p.store.attempts(id).at(-1)!.stop_reason, "stop: wrap it up");
    const w3 = await c.call("wait", { ids: [id], for: 30 });
    assert.equal(w3.structuredContent.reports[0].status, "stopped");
  } finally {
    await c.close();
  }
});

test("dispatch -> wait -> costs -> status over stdio", async () => {
  const p = makeProject();
  const c = new Client(p);
  try {
    await c.init();
    const d = await c.call("dispatch", { role: "explorer", brief: "find it", label: "x" });
    assert.match(d.structuredContent.run_id, /-explorer-/);
    assert.deepEqual(JSON.parse(d.content[0].text), d.structuredContent);

    const w = await c.call("wait", { ids: [d.structuredContent.run_id], for: 30 });
    assert.deepEqual(w.structuredContent.pending, []);
    assert.equal(w.structuredContent.reports[0].status, "done");
    assert.deepEqual(JSON.parse(w.content[0].text), w.structuredContent);

    const costs = await c.call("costs", {});
    assert.ok(costs.structuredContent.rows.length >= 1);

    const s = await c.call("status", { ids: [d.structuredContent.run_id] });
    assert.equal(s.structuredContent.items[0].status, "done");

    const bad = await c.call("dispatch", { role: "nope", brief: "x" });
    assert.equal(bad.isError, true);
  } finally {
    await c.close();
  }
});

test("F6 S8 MCP status matches CLI envelope contract and filtered arrays", async () => {
  const p = makeProject();
  const home = join(p.root, "f6-machine-home");
  p.ctx().env.MAESTRO_HOME = home;
  const c = new Client(p);
  try {
    await c.init();
    const unfiltered = await c.call("status", {});
    assert.deepEqual(Object.keys(unfiltered.structuredContent).sort(), ["machine", "runs", "throughput"]);
    assert.ok(unfiltered.structuredContent.machine);
    assert.deepEqual(unfiltered.structuredContent.runs, []);
    assert.deepEqual(unfiltered.structuredContent.machine.holders, []);
    assert.deepEqual(unfiltered.structuredContent.machine.queue, []);
    const byId = await c.call("status", { ids: ["missing"] });
    assert.equal(byId.isError, true);
    const active = await c.call("status", { active: true });
    assert.ok(Array.isArray(active.structuredContent.items));
  } finally { await c.close(); p.store.close(); }
});

test("F7 S12 MCP status projects explicit wait fields with a fake clock and injected lease deps", async () => {
  const p = makeProject();
  let clockNow = 1_800_000_000_000;
  const clock = { now: () => clockNow, advance: (ms: number) => { clockNow += ms; } };
  const env = { ...p.ctx().env, MAESTRO_HOME: join(p.root, "f7-mcp-home") };
  const deps = {
    env, homedir: () => env.HOME!, now: clock.now, procStart: () => "f7-holder-start", bootId: () => "f7-boot",
    readMounts: () => "rootfs / ext4 rw 0 0\n",
    hostProbe: { load1: () => 0, freeMemBytes: () => 4_000_000_000, cores: () => 8 },
  };
  const ctx = p.ctx({ now: clock.now });
  Object.assign(ctx, { env, leaseDeps: deps });
  const brief_path = join(p.runsDir, "f7-s12-mcp.brief.md");
  writeFileSync(brief_path, "brief");
  p.store.insertRun({ id: "f7-s12-mcp", role: "explorer", requested_tier: "free-cloud", label: "", tags: {}, brief_path,
    checkout: p.root, cwd: p.root, timeout_s: 60, deadline_at: clockNow + 60_000, created_at: clockNow, status: "running" });
  p.store.insertAttempt({ run_id: "f7-s12-mcp", n: 1, tier: "free-cloud", runtime: "opencode", model: "m",
    argv: [], env: {}, mux: "none", launched_at: clockNow - 10_000, pid: 101, log_path: join(p.runsDir, "f7-s12-mcp.1.jsonl") } as never);
  const { leaseDbPath } = await import("../../src/config/home.ts");
  const lease = await import("../../src/lease/db.ts");
  const dbPath = leaseDbPath(env, () => env.HOME!);
  lease.openLease(dbPath, deps as never);
  const blocker = lease.admitExplicit(dbPath, deps as never, {
    ownerKey: "f7-mcp-blocker", checkout: p.root, command: "block", commands: [{ kind: "explicit", command: "block" }],
    width: 1, rssBytes: 0, priority: 0, runId: null, attemptN: null,
    holder: { pid: 101, start: "f7-holder-start", bootId: "f7-boot" }, proof: "f7-mcp-blocker-proof", waitUntil: null,
  }, 1);
  assert.equal(blocker.ok, "granted");
  const queued = lease.admitExplicit(dbPath, deps as never, {
    ownerKey: "f7-mcp-owner", checkout: p.root, command: "heavy", commands: [{ kind: "explicit", command: "heavy" }],
    width: 1, rssBytes: 0, priority: 0, runId: "f7-s12-mcp", attemptN: 1,
    holder: { pid: 101, start: "f7-holder-start", bootId: "f7-boot" }, proof: "f7-mcp-proof", waitUntil: null,
  }, 1);
  assert.equal(queued.ok, "queued");
  clock.advance(10_000);

  const server = createServer(() => ctx, p.root, env);
  const [client, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.start();
  try {
    let serial = 0;
    const pending = new Map<number, (message: any) => void>();
    client.onmessage = (message) => { if ("id" in message) pending.get(Number(message.id))?.(message); };
    const request = (method: string, params: unknown): Promise<any> => new Promise((resolve) => {
      const id = ++serial;
      pending.set(id, resolve);
      void client.send({ jsonrpc: "2.0", id, method, params });
    });
    assert.ok((await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } })).result);
    await client.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    const filtered = await request("tools/call", { name: "status", arguments: { ids: ["f7-s12-mcp"] } });
    assert.equal(filtered.result.structuredContent.items[0].status, "waiting_lease");
    assert.equal(filtered.result.structuredContent.items[0].lease_wait_s, 10);
    assert.equal(filtered.result.structuredContent.items[0].lease_position, queued.ok === "queued" ? queued.position : -1);
    assert.equal(filtered.result.structuredContent.items[0].lease_waiter, "live");
    assert.ok(Array.isArray(filtered.result.structuredContent.items));
    const unfiltered = await request("tools/call", { name: "status", arguments: {} });
    assert.deepEqual(Object.keys(unfiltered.result.structuredContent).sort(), ["machine", "runs", "throughput"]);
    assert.ok(unfiltered.result.structuredContent.machine.queue.length >= 1);
  } finally {
    await client.close();
    p.store.close();
  }
});

test("wait sends a progress notification every 10 s when the client gave a progress token", async () => {
  const p = makeProject();
  p.bin("opencode", { stdout: fixture("opencode", "success"), sleep: "forever" });
  const c = new Client(p);
  try {
    await c.init();
    const id = (await c.call("dispatch", { role: "explorer", brief: "slow" })).structuredContent.run_id as string;
    const w = await c.call("wait", { ids: [id], for: 11 }, { progressToken: "tok" });
    assert.deepEqual(w.structuredContent.pending, [id]);
    const prog = c.notes.filter((m) => m.method === "notifications/progress");
    assert.equal(prog.length, 1);
    assert.equal(prog[0]!.params.progressToken, "tok");
    await c.call("stop", { ids: [id] });
    await c.call("wait", { ids: [id], for: 30 });
  } finally {
    await c.close();
  }
});

test("wait: a sleeping run is pending after `for`, with progress notifications and stop", async () => {
  const p = makeProject();
  p.bin("opencode", { stdout: fixture("opencode", "success"), sleep: "forever" });
  const c = new Client(p);
  try {
    await c.init();
    const d = await c.call("dispatch", { role: "explorer", brief: "slow" });
    const id = d.structuredContent.run_id as string;
    const w = await c.call("wait", { ids: [id], for: 1 }, { progressToken: "t1" });
    assert.deepEqual(w.structuredContent.pending, [id]);
    assert.deepEqual(w.structuredContent.reports, []);
    const st = await c.call("stop", { ids: [id], reason: "test" });
    assert.deepEqual(st.structuredContent.stopped, [id]);
    const w2 = await c.call("wait", { ids: [id], for: 30 });
    assert.equal(w2.structuredContent.reports[0].status, "stopped");
  } finally {
    await c.close();
  }
});

test("pr_create reports a rejected push as a tool error, not a protocol error", async () => {
  const p = makeProject(CONFIG.replace("multiplexer: none\n", "multiplexer: none\nissue_tracker: {kind: github, repo: o/r}\n"));
  const gitRoot = (...args: string[]) => execFileSync("git", ["-C", p.root, ...args], { encoding: "utf8" }).trim();
  writeFileSync(join(p.root, ".gitignore"), "/.maestro/maestro.db*\n/.maestro/runs/\n/bin/\n/ghbin/\n");
  commitInit(p.root);
  gitRoot("branch", "-M", "main");
  const originDir = join(p.root, "..", `origin-mcp-${Math.random().toString(36).slice(2)}.git`);
  initRepo(originDir, { bare: true });
  gitRoot("remote", "add", "origin", originDir);
  gitRoot("push", "-q", "origin", "main");
  gitRoot("checkout", "-q", "-b", "feat/x");
  writeFileSync(join(p.root, "feature.txt"), "x");
  commitInit(p.root);
  const gh = fakeGh(join(p.root, "ghbin"));
  const env = p.ctx().env;
  env.PATH = `${dirname(gh.bin)}:${env.PATH}`;
  const c = new Client(p);
  try {
    await c.init();
    const first = await c.call("pr_create", { title: "t", body: "b" });
    assert.equal(first.isError, undefined, JSON.stringify(first));
    execFileSync("git", ["-C", p.root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--amend", "-q", "-m", "amended"]);
    const r = await c.request("tools/call", { name: "pr_create", arguments: { title: "t", body: "b" } });
    assert.equal(r.error, undefined, JSON.stringify(r));
    assert.equal(r.result.isError, true);
    assert.match(r.result.content[0].text, /rejected/);
  } finally {
    await c.close();
  }
});

test("S1/S12: tune and balance_agents return parity with an alias warning and dry-run writes nothing", async () => {
  const p = makeProject(CONFIG + "billing: {claude: {mode: subscription}, codex: {mode: subscription}}\n");
  const c = new Client(p);
  try {
    await c.init();
    const tuned = await c.call("tune", { dry_run: true, set: { codex: 2 } });
    const result = await c.call("balance_agents", { dry_run: true, set: { codex: 2 } });
    assert.equal(result.isError, undefined);
    assert.deepEqual(Object.keys(tuned.structuredContent).sort(), ["excluded", "runtimes"]);
    assert.deepEqual(result.structuredContent, { ...tuned.structuredContent, warning: "balance_agents is deprecated; use tune" });
    assert.deepEqual(tuned.structuredContent.runtimes.map((r: any) => r.runtime).sort(), ["claude", "codex"]);
    assert.equal(tuned.structuredContent.runtimes.find((r: any) => r.runtime === "codex").weight, 2);
    assert.deepEqual((p.store as any).budget.overrides(), new Map());
    let stdout = "";
    const stream = new Writable({ write(chunk, _encoding, done) { stdout += chunk.toString(); done(); } });
    const code = await main(["tune", "--dry-run", "--set", "codex=2", "--json"], {
      cwd: p.root, env: p.ctx().env, stdout: stream, stderr: new Writable({ write(_chunk, _encoding, done) { done(); } }),
    });
    assert.equal(code, 0);
    assert.deepEqual(tuned.structuredContent, JSON.parse(stdout));
  } finally { await c.close(); p.store.close(); }
});

test("S12/S14: MCP tune probes through a fake Grok executable when refresh is due", async () => {
  const p = makeProject(CONFIG + "billing: {grok: {mode: subscription, budget: {tokens: 1000, window: 7d}}}\n");
  const dir = join(p.root, "fake-grok-bin");
  mkdirSync(dir, { recursive: true });
  const calls = join(p.root, "grok-calls.log");
  const binary = join(dir, "grok");
  const now = Date.now();
  const start = new Date(now - 24 * 60 * 60 * 1000).toISOString();
  const end = new Date(now + 6 * 24 * 60 * 60 * 1000).toISOString();
  const billingResponse = JSON.stringify({
    jsonrpc: "2.0", id: 3, result: { config: {
      creditUsagePercent: 48.0,
      currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", start, end },
    } },
  });
  writeFileSync(binary, [
    "#!/bin/sh",
    `printf '%s\\n' "$*" >> '${calls}'`,
    "IFS= read -r request; printf '%s\\n' '{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}'",
    "IFS= read -r request; printf '%s\\n' '{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{}}'",
    `IFS= read -r request; printf '%s\\n' '${billingResponse}'`,
  ].join("\n") + "\n");
  chmodSync(binary, 0o755);
  p.ctx().env.PATH = `${dir}:${p.ctx().env.PATH}`;
  const c = new Client(p);
  try {
    await c.init();
    const result = await c.call("tune", { dry_run: true });
    assert.equal(result.isError, undefined);
    assert.equal(result.structuredContent.runtimes.find((row: any) => row.runtime === "grok")?.source, "cli");
    assert.equal(result.structuredContent.runtimes.find((row: any) => row.runtime === "grok")?.usedPct, 0.48);
    const alias = await c.call("balance_agents", { dry_run: true });
    const { warning: _warning, ...aliasTune } = alias.structuredContent;
    assert.deepEqual(aliasTune.runtimes.map(({ runtime, source, window, usedPct }: any) => ({ runtime, source, window, usedPct })),
      result.structuredContent.runtimes.map(({ runtime, source, window, usedPct }: any) => ({ runtime, source, window, usedPct })));
    assert.deepEqual(readFileSync(calls, "utf8").trim().split("\n"), ["agent --no-leader stdio", "agent --no-leader stdio"]);
  } finally { await c.close(); p.store.close(); }
});

const F9_ASOF = 1_794_443_400_000; // 2026-11-12T00:30:00.000Z
const F9_WINDOW = 14 * 24 * 60 * 60 * 1000;
const F9_UNIT = "heavy commands completed per hour";
const F9_THROUGHPUT_KEYS = ["aggregate", "asOf", "coverage", "hourAlignment", "identities", "minSamples", "omitted", "session", "unit", "windowMs", "windowStart"];

function seedF9McpRun(p: Project, id: string): void {
  const brief = join(p.runsDir, `${id}.brief.md`);
  writeFileSync(brief, "brief");
  p.store.insertRun({
    id, role: "explorer", requested_tier: "free-cloud", label: "", tags: {}, brief_path: brief,
    checkout: p.root, cwd: p.root, timeout_s: 60, deadline_at: F9_ASOF + 60_000,
    created_at: F9_ASOF - 60_000, status: "running",
  } as any);
  p.store.insertAttempt({
    run_id: id, n: 1, tier: "free-cloud", runtime: "opencode", model: "m", argv: [], env: {},
    mux: "none", launched_at: F9_ASOF - 60_000, pid: 101,
    log_path: join(p.runsDir, `${id}.1.jsonl`),
  } as any);
}

test("F9 S13 MCP status carries throughput, filtered arrays omit it, and the description names both directions", async () => {
  const p = makeProject();
  const env = { ...p.ctx().env, MAESTRO_HOME: join(p.root, "f9-mcp-home") };
  const ctx = p.ctx({ now: () => F9_ASOF });
  Object.assign(ctx, { env });
  seedF9McpRun(p, "f9-mcp-run");

  const server = createServer(() => ctx, p.root, env);
  const [client, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.start();
  try {
    let serial = 0;
    const pending = new Map<number, (message: any) => void>();
    client.onmessage = (message) => { if ("id" in message) pending.get(Number(message.id))?.(message); };
    const request = (method: string, params: unknown): Promise<any> => new Promise((resolve) => {
      const id = ++serial;
      pending.set(id, resolve);
      void client.send({ jsonrpc: "2.0", id, method, params });
    });
    assert.ok((await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } })).result);
    await client.send({ jsonrpc: "2.0", method: "notifications/initialized" });

    const listed = await request("tools/list", {});
    const statusTool = listed.result.tools.find((tool: any) => tool.name === "status");
    assert.ok(statusTool);
    assert.match(statusTool.description, /throughput/);
    assert.match(statusTool.description, /Median wall time and load-failure rate: lower is better\./);
    assert.match(statusTool.description, /Completions per busy hour: higher is better\./);

    const unfiltered = await request("tools/call", { name: "status", arguments: {} });
    const envelope = unfiltered.result.structuredContent;
    assert.deepEqual(Object.keys(envelope).sort(), ["machine", "runs", "throughput"]);
    const throughput = envelope.throughput;
    assert.deepEqual(Object.keys(throughput).sort(), F9_THROUGHPUT_KEYS);
    assert.equal("error" in throughput, false);
    assert.equal(throughput.unit, F9_UNIT);
    assert.equal(throughput.hourAlignment, "utc");
    assert.equal(throughput.asOf, F9_ASOF);
    assert.equal(throughput.windowStart, F9_ASOF - F9_WINDOW);
    assert.equal(throughput.windowMs, F9_WINDOW);
    assert.equal(throughput.minSamples, 5);
    assert.deepEqual(throughput.aggregate, { baseline: null, brokered: null, comparison: "unknown" });
    assert.deepEqual(throughput.identities, []);
    assert.deepEqual(throughput.omitted, []);
    assert.equal(throughput.session, null);
    assert.deepEqual(throughput.coverage, [
      { runtime: "claude", coverage: "observed", counts: null },
      { runtime: "codex", coverage: "unobserved", counts: null },
      { runtime: "opencode", coverage: "unobserved", counts: null },
      { runtime: "grok", coverage: "unobserved", counts: null },
    ]);

    const { status: directStatus } = await import("../../src/dispatch/status.ts");
    const direct = await directStatus(ctx, {}) as any;
    assert.deepEqual(throughput, direct.throughput, "MCP returns the same throughput object status returns");

    const active = await request("tools/call", { name: "status", arguments: { active: true } });
    assert.ok(Array.isArray(active.result.structuredContent.items));
    assert.ok(active.result.structuredContent.items.every((row: any) => !("throughput" in row)), "filtered status rows have no throughput key");

    const byId = await request("tools/call", { name: "status", arguments: { ids: ["f9-mcp-run"] } });
    assert.ok(Array.isArray(byId.result.structuredContent.items));
    assert.equal(byId.result.structuredContent.items[0]?.run_id, "f9-mcp-run");
    assert.ok(byId.result.structuredContent.items.every((row: any) => !("throughput" in row)), "status <id> stays a StatusRow array");
  } finally {
    await client.close();
    p.store.close();
  }
});

test("#309: issue_relink repoints the controller worktree's saved issue", async () => {
  const p = makeProject();
  const gh = fakeGh(join(p.root, "ghbin"), {
    issues: [7, 8].map(number => ({ id: 1000 + number, number, title: `issue ${number}`, body: "", state: "open" as const, labels: [], type: null, html_url: `https://github.com/o/r/issues/${number}` })),
  });
  appendFileSync(join(p.root, ".maestro", "config.yml"), "issue_tracker: {kind: github, repo: o/r}\n");
  const env = p.ctx().env;
  env.PATH = `${dirname(gh.bin)}:${env.PATH}`;
  p.store.muxState.set("worktree", p.root, JSON.stringify({ mux: "none", ref: null, links: [], issue: "#7" }));
  const c = new Client(p);
  try {
    await c.init();
    assert.deepEqual((await c.call("issue_relink", { issue: "#8" })).structuredContent, { path: p.root, issue: "#8", previous: "#7" });
    assert.equal(JSON.parse(p.store.muxState.get("worktree", p.root)!).issue, "#8");
  } finally { await c.close(); }
});
