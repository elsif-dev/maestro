import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, readdirSync, readlinkSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { type FeatureAudit, RUN_ORDER, RUNS, auditWorld, expectedBeta, expectedComplete, seedBeta, seedComplete, seedCorrupt, seedRuns } from "../helpers/audit-fixture.ts";
import { commitInit, CONFIG, fixture, makeProject } from "../helpers/project.ts";
import { fakeGh } from "../helpers/fake-gh.ts";
import { featureStage } from "../../src/feature/surface.ts";
import { writePr } from "../../src/pr/state.ts";

const MAIN = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "cli", "main.ts");
const MCP_ENTRY = join(dirname(fileURLToPath(import.meta.url)), "..", "helpers", "mcp-entry.ts");

/** A minimal JSON-RPC client over an `maestro mcp` child process's stdio. */
function mcpClient(p: { root: string; ctx(): { env: Record<string, string> } }, env = p.ctx().env, cwd = p.root, fixtureHost = false) {
  const c = spawn(process.execPath, fixtureHost ? [MCP_ENTRY, p.root] : [MAIN, "mcp"], {
    cwd, env: fixtureHost ? { ...env, MCP_TEST_ENV: JSON.stringify(env) } : env, stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  c.stderr.on("data", (d: Buffer) => { stderr += d.toString(); });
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
  return { child: c, req, call, init, close, stderr: () => stderr };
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
      "answer", "balance_agents", "bug_report_context", "bug_report_file", "bug_report_search", "configure_check", "costs", "create_worktree", "dispatch", "feature_approve", "feature_check", "feature_finish", "feature_gate", "feature_gate_ask", "feature_gate_verdict", "feature_new", "feature_resolve", "feature_signoff", "feature_stage", "feature_start", "feature_ux_start", "features_list", "inbox", "issue_comment", "issue_create", "issue_detect", "issue_get", "issue_link", "issue_relations", "issue_relink", "issue_search", "issue_setup", "issue_unlink", "issue_update", "lease_acquire", "lease_cancel", "lease_poll", "lease_release", "merge_queue_dequeue", "merge_queue_enqueue", "merge_queue_next", "merge_queue_resume", "merge_queue_status", "merge_queue_update", "merge_queue_wait", "open_page", "ports", "pr_create", "pr_merge", "pr_rerun", "pr_watch", "remove_worktree", "resume", "send", "session_kickoff", "session_restart", "session_wrapup", "signoff_open", "start_work", "status", "stop", "task_add", "task_tree", "task_tree_close", "task_tree_create", "task_trees", "task_update", "tune", "ux_address", "ux_annotations", "ux_check", "ux_init", "ux_revert", "ux_settle", "ux_snapshot", "ux_versions", "wait", "workspace_clone", "workspace_commit", "workspace_detect", "workspace_validate_docs_home",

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
  const client = mcpClient(p, p.ctx().env, p.root, true);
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

function withoutAudit<T extends object>(report: T): Omit<T, "audit"> {
  const copy = { ...report } as T & { audit?: unknown };
  delete copy.audit;
  return copy;
}

type McpBody = { audits?: FeatureAudit[]; runs?: { run_id?: string }[]; machine?: unknown; throughput?: unknown; items?: { run_id?: string; audit?: FeatureAudit; cwd?: unknown; throughput?: unknown }[] };

test("F6 audit S2 S8 MCP feature_stage returns the same enriched audit as feature stage", async () => {
  const world = auditWorld();
  const client = mcpClient(world, world.env, world.alpha.cwd);
  try {
    seedComplete(world.store, world.alpha);
    await client.init();
    const response = await client.call("feature_stage", {});
    assert.equal(response.result?.isError, undefined, `${client.stderr()}${JSON.stringify(response)}`);
    const report = response.result.structuredContent as { ref?: { key?: string }; audit?: FeatureAudit };
    assert.equal(report.ref?.key, world.alpha.ref.key);
    const direct = await featureStage(world.alpha.cwd, world.env);
    assert.deepEqual(withoutAudit(report), withoutAudit(direct));
    assert.equal(Object.keys(report).at(-1), "audit", "MCP feature_stage must append audit last");
    assert.deepEqual(report.audit, expectedComplete(world.alpha));
  } finally { await client.close(); world.close(); }
});

test("F6 audit S4 S8 MCP status awaits unfiltered audits in first-seen order and still rejects an unknown run", async () => {
  const world = auditWorld();
  const client = mcpClient(world, world.env);
  try {
    seedComplete(world.store, world.alpha);
    seedBeta(world.store, world.beta);
    seedRuns(world);
    await client.init();
    const response = await client.call("status", {});
    assert.equal(response.result?.isError, undefined, `${client.stderr()}${JSON.stringify(response)}`);
    const body = response.result.structuredContent as McpBody;
    assert.deepEqual(Object.keys(body).filter((key) => key !== "audits").sort(), ["machine", "runs", "throughput"]);
    assert.deepEqual(body.runs?.map((row) => row.run_id), [...RUN_ORDER]);
    assert.equal(body.runs?.every((row) => !Object.hasOwn(row, "audit") && !Object.hasOwn(row, "cwd")), true);
    assert.equal(Object.keys(body).at(-1), "audits", "unfiltered MCP status must append audits last");
    assert.deepEqual(body.audits, [expectedComplete(world.alpha), expectedBeta(world.beta)]);
    const missing = await client.call("status", { ids: ["missing-audit-run"] });
    assert.equal(missing.result?.isError, true, JSON.stringify(missing));
    assert.match(missing.result.content[0].text, /unknown run missing-audit-run/);
  } finally { await client.close(); world.close(); }
});

test("F6 audit S5 S8 MCP status ids keep an items array and attach audit only to the first returned row", async () => {
  const world = auditWorld();
  const client = mcpClient(world, world.env);
  try {
    seedComplete(world.store, world.alpha);
    seedBeta(world.store, world.beta);
    seedRuns(world);
    await client.init();
    const ids = [RUNS.alpha2, RUNS.plain, RUNS.beta1, RUNS.alpha1, RUNS.numbered];
    const response = await client.call("status", { ids });
    assert.equal(response.result?.isError, undefined, `${client.stderr()}${JSON.stringify(response)}`);
    const rows = (response.result.structuredContent as McpBody).items;
    assert.ok(Array.isArray(rows), "filtered MCP status must stay wrapped as { items }");
    assert.deepEqual(rows?.map((row) => row.run_id), ids);
    assert.deepEqual(rows?.[0]?.audit, expectedComplete(world.alpha));
    assert.equal(Object.hasOwn(rows?.[1] ?? {}, "audit"), false);
    assert.deepEqual(rows?.[2]?.audit, expectedBeta(world.beta));
    assert.equal(Object.hasOwn(rows?.[3] ?? {}, "audit"), false);
    assert.equal(Object.hasOwn(rows?.[4] ?? {}, "audit"), false);
    assert.equal(rows?.every((row) => !Object.hasOwn(row, "cwd") && !Object.hasOwn(row, "throughput")), true);
  } finally { await client.close(); world.close(); }
});

test("F6 audit S5 S8 MCP status active keeps an items array and attaches audit only to the first row of each feature", async () => {
  const world = auditWorld();
  const client = mcpClient(world, world.env);
  try {
    seedComplete(world.store, world.alpha);
    seedBeta(world.store, world.beta);
    seedRuns(world);
    await client.init();
    const response = await client.call("status", { active: true });
    assert.equal(response.result?.isError, undefined, `${client.stderr()}${JSON.stringify(response)}`);
    const rows = (response.result.structuredContent as McpBody).items;
    assert.ok(Array.isArray(rows), "active MCP status must stay wrapped as { items }");
    assert.deepEqual(rows?.map((row) => row.run_id), [...RUN_ORDER]);
    assert.deepEqual(rows?.[0]?.audit, expectedComplete(world.alpha));
    assert.deepEqual(rows?.[1]?.audit, expectedBeta(world.beta));
    assert.equal(Object.hasOwn(rows?.[2] ?? {}, "audit"), false);
    assert.equal(Object.hasOwn(rows?.[3] ?? {}, "audit"), false);
    assert.equal(Object.hasOwn(rows?.[4] ?? {}, "audit"), false);
  } finally { await client.close(); world.close(); }
});

test("F6 audit S6 MCP no-record status keeps runs, machine, and throughput with no audit keys", async () => {
  const world = auditWorld();
  const client = mcpClient(world, world.env);
  try {
    seedRuns(world);
    await client.init();
    const response = await client.call("status", {});
    assert.equal(response.result?.isError, undefined, `${client.stderr()}${JSON.stringify(response)}`);
    const body = response.result.structuredContent as McpBody;
    assert.deepEqual(Object.keys(body).sort(), ["machine", "runs", "throughput"]);
    assert.deepEqual(body.runs?.map((row) => row.run_id), [...RUN_ORDER]);
    assert.equal(JSON.stringify(body).includes('"audit"'), false);
    const active = await client.call("status", { active: true });
    assert.equal(active.result?.isError, undefined, JSON.stringify(active));
    const rows = (active.result.structuredContent as McpBody).items;
    assert.ok(Array.isArray(rows));
    assert.equal(JSON.stringify(rows).includes('"audit"'), false);
    assert.deepEqual(rows?.map((row) => row.run_id), [...RUN_ORDER]);
  } finally { await client.close(); world.close(); }
});

test("F6 audit store failure: MCP feature_stage surfaces the audit store error", async () => {
  const world = auditWorld();
  const client = mcpClient(world, world.env, world.alpha.cwd);
  try {
    seedCorrupt(world);
    await client.init();
    const response = await client.call("feature_stage", {});
    const blob = JSON.stringify(response);
    assert.ok(/unsupported gate event version/.test(blob), `MCP feature_stage returned a report instead of the audit store error: ${blob.slice(0, 500)} ${client.stderr()}`);
    const failed = Boolean(response.error) || response.result?.isError === true;
    assert.equal(failed, true, blob);
    assert.equal(blob.includes("feature_key"), false, "a store failure must not return a partial audit");
  } finally { await client.close(); world.close(); }
});

test("S7/S8: the controller pr_merge tool exposes user_requested and passes it to the auto_merge gate", async () => {
  const p = makeProject(CONFIG + "features: {auto_merge: false}\nissue_tracker: {kind: github, repo: o/r}\n");
  const head = commitInit(p.root);
  const tree = execFileSync("git", ["-C", p.root, "rev-parse", "HEAD^{tree}"], { encoding: "utf8" }).trim();
  const fake = fakeGh(join(p.root, "ghbin"), { pulls: [{ number: 1, head: "main", base: "main", title: "test", body: "", state: "open", merged: false, sha: head }] });
  const env = p.ctx().env;
  env.PATH = `${dirname(fake.bin)}:${env.PATH}`;
  writePr(p.store, p.root, { number: 1, url: "https://github.com/o/r/pull/1", branch: "main", base: head, rounds: 0, reruns: {} });
  p.store.insertRun({ id: "review", role: "reviewer", requested_tier: "x", label: "", tags: {}, brief_path: "", checkout: p.root, cwd: p.root, timeout_s: 1, deadline_at: 1, created_at: 1, status: "done", concluded_at: 1, report: { result: "verdict: approve" } });
  p.store.insertAttempt({ run_id: "review", n: 1, tier: "x", runtime: "codex", model: "x", argv: [], env: {}, mux: "none", log_path: "", tree, ended_at: 1 });
  const client = mcpClient(p, env);
  try {
    await client.init();
    const list = await client.req("tools/list", {});
    const tool = list.result.tools.find((t: { name: string }) => t.name === "pr_merge");
    assert.ok(tool, "pr_merge tool must be registered");
    assert.ok(tool.inputSchema.properties.user_requested, "pr_merge must expose user_requested");

    const refused = await client.call("pr_merge", { cwd: p.root });
    assert.equal(refused.result.structuredContent.merged, false, JSON.stringify(refused));
    assert.equal(refused.result.structuredContent.gates.find((g: { name: string }) => g.name === "auto_merge")?.ok, false);

    const allowed = await client.call("pr_merge", { cwd: p.root, user_requested: true });
    assert.equal(allowed.result.structuredContent.gates.find((g: { name: string }) => g.name === "auto_merge")?.ok, true, JSON.stringify(allowed));
    assert.equal(allowed.result.structuredContent.merged, true, JSON.stringify(allowed));
  } finally { await client.close(); p.store.close(); }
});
