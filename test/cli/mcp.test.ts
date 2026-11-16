import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readdirSync, readlinkSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { commitInit, fixture, makeProject } from "../helpers/project.ts";
import { fakeGh } from "../helpers/fake-gh.ts";

const MAIN = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "cli", "main.ts");

/** A minimal JSON-RPC client over an `maestro mcp` child process's stdio. */
function mcpClient(p: ReturnType<typeof makeProject>, env = p.ctx().env) {
  const c = spawn(process.execPath, [MAIN, "mcp"], { cwd: p.root, env, stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map<number, (m: any) => void>();
  let buf = "";
  c.stdout.on("data", (d: Buffer) => {
    buf += d.toString();
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      const m = JSON.parse(line);
      pending.get(m.id)?.(m);
    }
  });
  let next = 1;
  const req = (method: string, params: unknown): Promise<any> =>
    new Promise((res) => {
      const id = next++;
      pending.set(id, res);
      c.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  const call = (name: string, args: unknown) => req("tools/call", { name, arguments: args });
  const init = async () => {
    await req("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
    c.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  };
  const close = () => new Promise<void>((r) => { c.once("exit", () => r()); c.stdin.end(); });
  return { child: c, req, call, init, close };
}

test("maestro mcp serves bug-report tools without config and preserves config errors for other tools", async () => {
  const p = makeProject();
  const env = p.ctx().env;
  const gh = fakeGh(join(p.root, "ghbin"), { labels: [{ name: "bug", color: "123456", description: "" }] });
  env.PATH = `${dirname(gh.bin)}:${env.PATH}`;
  rmSync(join(p.root, ".maestro", "config.yml"));
  const client = mcpClient(p, env);
  try {
    await client.init();
    const context = await client.call("bug_report_context", {});
    assert.equal(context.result.structuredContent.multiplexer, "unknown");
    const search = await client.call("bug_report_search", { text: "Crash" });
    assert.deepEqual(search.result.structuredContent.results, []);
    const preview = await client.call("bug_report_file", { title: "Crash", summary: "summary", happened: "failed", repro: "step", expected: "works", actual: "fails", severity: 2, severity_reason: "limited", dry_run: true });
    assert.equal(preview.result.structuredContent.repo, "elsif-dev/maestro");
    const issue = await client.call("issue_detect", {});
    assert.equal(issue.result.isError, true);
    assert.match(issue.result.content[0].text, /config.yml is missing/);
    const wait = await client.call("wait", { ids: ["missing"], for: 0 });
    assert.equal(wait.result.isError, true);
    assert.match(wait.result.content[0].text, /config.yml is missing/);
    const acquire = await client.call("lease_acquire", { command: "npm run build" });
    assert.equal(acquire.result.isError, true);
    assert.match(acquire.result.content[0].text, /config.yml is missing/);
    assert.doesNotMatch(acquire.result.content[0].text, /TypeError/);
  } finally { client.child.kill(); }
});

test("maestro mcp serves the tools over stdio and routes _run through the CLI", async () => {
  const p = makeProject();
  const c = spawn(process.execPath, [MAIN, "mcp"], { cwd: p.root, env: p.ctx().env, stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map<number, (m: any) => void>();
  let buf = "";
  c.stdout.on("data", (d: Buffer) => {
    buf += d.toString();
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      const m = JSON.parse(line);
      pending.get(m.id)?.(m);
    }
  });
  let next = 1;
  const req = (method: string, params: unknown): Promise<any> =>
    new Promise((res) => {
      const id = next++;
      pending.set(id, res);
      c.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  try {
    const init = await req("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
    assert.ok(init.result, JSON.stringify(init));
    c.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    const list = await req("tools/list", {});
    assert.deepEqual(list.result.tools.map((t: { name: string }) => t.name).sort(), [
      "answer", "balance_agents", "bug_report_context", "bug_report_file", "bug_report_search", "configure_check", "costs", "create_worktree", "dispatch", "feature_approve", "feature_check", "feature_finish", "feature_gate", "feature_gate_verdict", "feature_new", "feature_resolve", "feature_signoff", "feature_stage", "feature_start", "feature_ux_start", "inbox", "issue_comment", "issue_create", "issue_detect", "issue_get", "issue_link", "issue_relations", "issue_search", "issue_setup", "issue_unlink", "issue_update", "lease_acquire", "lease_cancel", "lease_poll", "lease_release", "merge_queue_dequeue", "merge_queue_enqueue", "merge_queue_next", "merge_queue_resume", "merge_queue_status", "merge_queue_update", "merge_queue_wait", "open_page", "ports", "pr_create", "pr_merge", "pr_rerun", "pr_watch", "remove_worktree", "resume", "send", "session_kickoff", "session_restart", "session_wrapup", "signoff_open", "start_work", "status", "stop", "task_add", "task_tree", "task_tree_close", "task_tree_create", "task_trees", "task_update", "tune", "ux_address", "ux_annotations", "ux_check", "ux_init", "ux_revert", "ux_settle", "ux_snapshot", "ux_versions", "wait",

    ]);
    const d = await req("tools/call", { name: "dispatch", arguments: { role: "explorer", brief: "find it" } });
    const id = d.result.structuredContent.run_id as string;
    assert.match(id, /-explorer-/);
    const w = await req("tools/call", { name: "wait", arguments: { ids: [id], for: 30 } });
    assert.equal(w.result.structuredContent.reports[0].status, "done");
  } finally {
    await new Promise<void>((r) => {
      c.once("exit", () => r());
      c.stdin.end();
    });
  }
});

test('maestro mcp exposes open_page targets and rejects mixed inputs', async () => {
  const p = makeProject();
  const client = mcpClient(p);
  try {
    await client.init();
    const list = await client.req('tools/list', {});
    const tool = list.result.tools.find((item: { name: string }) => item.name === 'open_page');
    assert.ok(tool);
    for (const key of ['path', 'url', 'ref', 'kind']) assert.ok(tool.inputSchema.properties[key], key);
    assert.deepEqual(tool.inputSchema.properties.kind.enum, ['prd', 'architecture', 'ux', 'qa-plan', 'plan', 'signoff', 'mockup']);
    const invalid = await client.call('open_page', { path: 'docs/setup.md', url: 'http://127.0.0.1:65530/' });
    assert.equal(invalid.result.isError, true);
  } finally { await client.close(); p.store.close(); }
});

test("maestro mcp session_restart accepts the CLI-equivalent branch list and cursor", async () => {
  const p = makeProject();
  const client = mcpClient(p);
  try {
    await client.init();
    const listed = await client.req("tools/list", {});
    const tool = listed.result.tools.find((item: { name: string }) => item.name === "session_restart");
    assert.ok(tool);
    assert.ok(tool.inputSchema.properties.branches);
    assert.ok(tool.inputSchema.properties.cursor);
    const result = await client.call("session_restart", { branches: ["feat/a", "feat/b"] });
    assert.equal(result.result.isError, undefined);
    assert.ok(result.result.structuredContent.done === false || result.result.structuredContent.done === true || result.result.structuredContent.busy === true);
    const invalid = await client.call("session_restart", { cursor: "cursor" });
    assert.equal(invalid.result.isError, true);
    assert.match(JSON.stringify(invalid), /cursor/i);
  } finally { await client.close(); p.store.close(); }
});

test("MCP named worktree tools pass branch and base through", async () => {
  const p = makeProject();
  const base = commitInit(p.root);
  const client = mcpClient(p);
  await client.init();
  try {
    const created = await client.call("create_worktree", { branch: "feat/mcp", base: "HEAD", mux: "none" });
    assert.equal(created.result.structuredContent.branch, "feat/mcp");
    assert.equal(created.result.structuredContent.base, base);
    const path = join(p.root, ".maestro", "worktrees", "feat-mcp");
    assert.equal(created.result.structuredContent.path, path);
    assert.equal(existsSync(path), true);
    const removed = await client.call("remove_worktree", { branch: "feat/mcp" });
    assert.deepEqual(removed.result.structuredContent, { branch: "feat/mcp", path, removed: true, branch_deleted: true });
  } finally {
    await client.close();
  }
});

test("MCP dispatch and resume schemas accept herdr", async () => {
  const p = makeProject();
  const client = mcpClient(p);
  await client.init();
  try {
    const list = await client.req("tools/list", {});
    for (const name of ["dispatch", "resume"]) {
      const tool = list.result.tools.find((item: { name: string }) => item.name === name);
      assert.ok(tool, name);
      assert.ok(tool.inputSchema.properties.mux.enum.includes("herdr"), name);
    }
  } finally {
    await client.close();
  }
});

test("MCP dispatch passes worktree true through", async () => {
  const p = makeProject();
  commitInit(p.root);
  const client = mcpClient(p);
  await client.init();
  try {
    const d = await client.call("dispatch", { role: "ts-writer", brief: "x", worktree: true });
    const id = d.result.structuredContent.run_id as string;
    assert.equal(p.store.getRun(id)?.worktree?.path, join(p.root, ".maestro", "worktrees", id));
  } finally {
    await client.close();
  }
});

test("Important 3: repeated tool calls do not accumulate open handles on maestro.db", async () => {
  const p = makeProject();
  const client = mcpClient(p);
  await client.init();
  try {
    const dbFds = () => {
      const dir = `/proc/${client.child.pid}/fd`;
      return readdirSync(dir).filter((fd) => {
        try { return readlinkSync(join(dir, fd)).includes("maestro.db"); } catch { return false; }
      }).length;
    };
    await client.call("status", {});
    const after1 = await new Promise<number>((r) => setImmediate(() => r(dbFds())));
    for (let i = 0; i < 8; i++) await client.call("status", {});
    const after9 = dbFds();
    assert.equal(after9, after1, `fds open on maestro.db grew from ${after1} to ${after9} across repeated tool calls`);
  } finally {
    await client.close();
  }
});

test("Important 2: MCP dispatch's mux argument keeps a rerun on none even when the server's config default is cmux", async () => {
  const p = makeProject();
  appendFileSync(join(p.root, ".maestro", "config.local.yml"), "multiplexer: cmux\n");
  p.bin("opencode", {
    stdout: fixture("opencode", "success"),
    byArgs: { "opencode/big-pickle": { stdout: fixture("opencode", "model_unavailable"), status: 1 } },
  });
  const client = mcpClient(p);
  await client.init();
  try {
    const d = await client.call("dispatch", { role: "explorer", brief: "b", mux: "none" });
    const id = d.result.structuredContent.run_id as string;
    const w = await client.call("wait", { ids: [id], for: 30 });
    assert.equal(w.result.structuredContent.reports[0].status, "done", JSON.stringify(w.result));
    assert.equal(w.result.structuredContent.reports[0].attempts.length, 2);
  } finally {
    await client.close();
  }
});
