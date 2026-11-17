import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Writable } from "node:stream";
import { test } from "node:test";
import { commitInit, makeProject } from "../helpers/project.ts";
import { USAGE } from "../../src/cli/args.ts";
import { main } from "../../src/cli/main.ts";
import { startDeps, startFeature } from "../../src/feature/start.ts";
import { recordPath, stopServe } from "../../src/serve/lifecycle.ts";
import type { Multiplexer } from "../../src/mux/mux.ts";
import { serveChildrenForRoot } from "../global-setup.ts";
import { MAIN_FILE } from "../../src/cli/context.ts";

const prd = `# Demo\n**Status:** Draft\n\n## Problem\nP\n## Who it serves\nU\n## Outcomes\nO\n## Sub-features\n| Id | Sub-feature | Epic | Serves | Depends on | Issue |\n|---|---|---|---|---|---|\n| F3 | Workflow | E1 | U | | |\n## Out of scope\nN\n## Risks and open questions\nR\n### F3. Workflow\n- Given x When y Then z\n`;

function fixture(p: ReturnType<typeof makeProject>) {
  mkdirSync(join(p.root, ".maestro/docs/prd"), { recursive: true });
  writeFileSync(join(p.root, ".maestro/docs/prd/2026-10-20-demo.md"), prd);
  commitInit(p.root);
}

test("feature start builds the exact kickoff, recognizes existing worktrees, and rejects worktree cwd", async () => {
  const p = makeProject();
  fixture(p);
  const originalStart = startDeps.startWork;
  const originalServe = startDeps.serve;
  let prompt = "";
  startDeps.startWork = async (_ctx, o) => {
    prompt = o.prompt;
    return { branch: o.branch, path: join(p.root, ".maestro/worktrees/feat-demo-f3-workflow"), base: "", workspace: null, ports: {}, controller: { command: "claude" } };
  };
  startDeps.serve = async () => ({ url: "http://127.0.0.1:1234", port: 1234, pid: 1, started: true });
  try {
    const out = await startFeature(p.ctx(), { cwd: p.root, ref: "F3" });
    assert.equal(out.ref.branch, "feat/demo-f3-workflow");
    assert.equal(out.docs_url, "http://127.0.0.1:1234/docs/");
    assert.equal(prompt, "/feature-start F3, continuing a hand-off.");

    const path = join(p.root, ".maestro/worktrees/feat-demo-f3-workflow");
    execFileSync("git", ["-C", p.root, "worktree", "add", "-b", out.ref.branch, path]);
    const existing = await startFeature(p.ctx(), { cwd: p.root, ref: "F3" });
    assert.equal(existing.existing, true);
    assert.equal(existing.controller, "existing");
    assert.equal(existing.hint, "if no controller is running there, start one with maestro start feat/demo-f3-workflow --reopen");
    assert.equal(existing.url, "http://127.0.0.1:1234");
    assert.equal(existing.docs_url, "http://127.0.0.1:1234/docs/");
    assert.equal(existing.path, path);
    assert.equal(existing.stage, "design");
    const architecture = join(path, ".maestro/docs/features/demo/F3-workflow/architecture.md");
    mkdirSync(join(path, ".maestro/docs/features/demo/F3-workflow"), { recursive: true });
    writeFileSync(architecture, "# Architecture\n**Status:** Approved\n\n## User-visible\nNo\n\n## Design\nA simple design.\n");
    execFileSync("git", ["-C", path, "add", "--", architecture]);
    execFileSync("git", ["-C", path, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--only", "-m", "architecture: approve demo/F3-workflow", "--", architecture]);
    const advanced = await startFeature(p.ctx(), { cwd: p.root, ref: "F3" });
    assert.equal(advanced.existing, true);
    assert.equal(advanced.stage, "qa-plan");
    await assert.rejects(startFeature(p.ctx(), { cwd: path, ref: "F3" }), /run feature start from the main checkout/);
  } finally { startDeps.startWork = originalStart; startDeps.serve = originalServe; p.store.close(); }
});

test("feature start passes report_to through to startWork", async () => {
  const p = makeProject();
  fixture(p);
  const originalStart = startDeps.startWork;
  const originalServe = startDeps.serve;
  let seenReportTo: string | undefined;
  startDeps.startWork = async (_ctx, o) => {
    seenReportTo = o.reportTo;
    return { branch: o.branch, path: p.root, base: "", workspace: null, ports: {}, controller: "started" };
  };
  startDeps.serve = async () => ({ url: "http://127.0.0.1:1234", port: 1234, pid: 1, started: true });
  try {
    await startFeature(p.ctx(), { cwd: p.root, ref: "F3", reportTo: "main-session" });
    assert.equal(seenReportTo, "main-session");
  } finally { startDeps.startWork = originalStart; startDeps.serve = originalServe; p.store.close(); }
});

test('feature start derives existing user-visible stage for a legacy approved UX doc', async () => {
  const p = makeProject();
  fixture(p);
  const path = join(p.root, '.maestro/worktrees/feat-demo-f3-workflow');
  const folder = '.maestro/docs/features/demo/F3-workflow';
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  mkdirSync(join(p.root, folder), { recursive: true });
  writeFileSync(join(p.root, folder, 'architecture.md'), '# Architecture\n**Status:** Approved\n**User-visible:** yes\n');
  git(p.root, 'add', '--', join(folder, 'architecture.md'));
  git(p.root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--only', '-m', 'architecture: approve demo/F3-workflow', '--', join(folder, 'architecture.md'));
  writeFileSync(join(p.root, folder, 'ux.md'), '# UX\n**Status:** Approved\n');
  git(p.root, 'add', '--', join(folder, 'ux.md'));
  git(p.root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--only', '-m', 'ux: approve demo/F3-workflow', '--', join(folder, 'ux.md'));
  git(p.root, 'worktree', 'add', '-b', 'feat/demo-f3-workflow', path);
  const originalServe = startDeps.serve;
  startDeps.serve = async () => ({ url: null, port: 0, pid: 1, started: true });
  try {
    const result = await startFeature(p.ctx(), { cwd: p.root, ref: 'F3' });
    assert.equal(result.stage, 'qa-plan');
  } finally { startDeps.serve = originalServe; p.store.close(); }
});

test("feature start turns serve failures into warnings and runs the started hook", async () => {
  const p = makeProject();
  fixture(p);
  const originalStart = startDeps.startWork;
  const originalServe = startDeps.serve;
  startDeps.startWork = async (_ctx, o) => ({ branch: o.branch, path: p.root, base: "", workspace: null, ports: {}, controller: "started" });
  startDeps.serve = async () => { throw new Error("serve unavailable"); };
  let hookRef = "";
  try {
    const out = await startFeature(p.ctx(), { cwd: p.root, ref: "F3", hooks: { onStarted: async (ref) => { hookRef = ref.key; return null; } } });
    assert.equal(out.url, null);
    assert.equal(out.warning, "serve unavailable");
    assert.equal(hookRef, "demo/F3-workflow");
  } finally { startDeps.startWork = originalStart; startDeps.serve = originalServe; p.store.close(); }
});

test("feature start reuses a live server record", async (t) => {
  const p = makeProject();
  const path = join(p.root, ".maestro/worktrees/feat-demo-f3-workflow");
  mkdirSync(join(p.root, ".maestro/docs/prd"), { recursive: true });
  writeFileSync(join(p.root, ".maestro/docs/prd/2026-10-20-demo.md"), prd);
  commitInit(p.root);
  execFileSync("git", ["-C", p.root, "worktree", "add", "-b", "feat/demo-f3-workflow", path]);
  const ctx = p.ctx({ self: [process.execPath, MAIN_FILE] });
  const record = await startDeps.serve(ctx, { cwd: path });
  t.after(async () => { await stopServe(ctx, { cwd: path }); p.store.close(); });
  const feature = await startFeature(ctx, { cwd: p.root, ref: "F3" });
  const reused = await startDeps.serve(ctx, { cwd: path });
  assert.equal(reused.started, false);
  assert.equal(reused.pid, record.pid);
  assert.equal(feature.url, record.url);
});

test("feature start CLI and MCP surfaces accept a ref and return structured result", async () => {
  const p = makeProject();
  fixture(p);
  execFileSync("git", ["-C", p.root, "worktree", "add", "-b", "feat/demo-f3-workflow", join(p.root, ".maestro/worktrees/feat-demo-f3-workflow")]);
  const output = (f: (s: string) => void) => new Writable({ write(c, _e, done) { f(c.toString()); done(); } });
  let pid: number | undefined;
  try {
    let stdout = "";
    const code = await main(["feature", "start", "F3", "--report-to", "main-session"], { cwd: p.root, env: p.ctx().env, stdout: output((s) => stdout += s), stderr: output(() => {}) });
    assert.equal(code, 0);
    assert.equal(JSON.parse(stdout).ref.key, "demo/F3-workflow");
    assert.match(USAGE, /feature start REF.*\[--report-to NAME\]/);

    const child = spawn(process.execPath, [join(process.cwd(), "src/cli/main.ts"), "mcp"], { cwd: p.root, env: p.ctx().env, stdio: ["pipe", "pipe", "pipe"] });
    const pending = new Map<number, (value: any) => void>();
    let buffer = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      for (let i = buffer.indexOf("\n"); i >= 0; i = buffer.indexOf("\n")) {
        const line = buffer.slice(0, i); buffer = buffer.slice(i + 1);
        if (!line.trim()) continue;
        const message = JSON.parse(line);
        pending.get(message.id)?.(message);
      }
    });
    let id = 0;
    const request = (method: string, params: unknown) => new Promise<any>((resolve) => {
      const requestId = ++id; pending.set(requestId, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }) + "\n");
    });
    try {
      await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
      const result = await request("tools/call", { name: "feature_start", arguments: { ref: "F3", report_to: "main-session" } });
      assert.equal(result.result.structuredContent.ref.key, "demo/F3-workflow");
    } finally {
      await new Promise<void>((resolve) => { child.once("exit", () => resolve()); child.stdin.end(); });
    }
  } finally {
    const path = recordPath(p.root, "feat/demo-f3-workflow");
    try {
      if (existsSync(path)) pid = (JSON.parse(readFileSync(path, "utf8")) as { pid: number }).pid;
    } finally {
      try { await stopServe(p.ctx(), { cwd: join(p.root, ".maestro/worktrees/feat-demo-f3-workflow") }); }
      finally { p.store.close(); }
    }
  }
  assert.ok(pid, "feature start did not create a docs server");
  for (let attempt = 0; attempt < 20; attempt++) {
    try { process.kill(pid, 0); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") break; throw error; }
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }, "feature start left its docs server running");
  const root = join(p.root, ".maestro/worktrees/feat-demo-f3-workflow");
  for (let attempt = 0; attempt < 20 && serveChildrenForRoot(root).length; attempt++) {
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }
  assert.deepEqual(serveChildrenForRoot(root), [], "feature start left a serve or proxy child running");
});

test("feature start CLI uses the configured multiplexer and starts the controller", async () => {
  const p = makeProject();
  fixture(p);
  const originalServe = startDeps.serve;
  startDeps.serve = async () => ({ url: "http://127.0.0.1:1234", port: 1234, pid: 1, started: true });
  const opened: string[] = [];
  const controllers: unknown[] = [];
  const mux: Multiplexer = {
    name: "herdr",
    capabilities: new Set(["worktree"]),
    host: async () => null, alive: async () => true, close: async () => "closed", label: async () => {},
    openWorktree: async ({ path }) => { opened.push(path); return { workspace: "w1" }; },
    startController: async (ref) => { controllers.push(ref); },
  };
  const output = (f: (s: string) => void) => new Writable({ write(c, _e, done) { f(c.toString()); done(); } });
  try {
    let stdout = "", stderr = "";
    const code = await main(["feature", "start", "F3"], { cwd: p.root, env: p.ctx().env, mux, stdout: output((s) => stdout += s), stderr: output((s) => stderr += s) });
    assert.equal(code, 0, stderr);
    const out = JSON.parse(stdout);
    assert.equal(out.controller, "started");
    assert.deepEqual(opened, [out.path]);
    assert.deepEqual(controllers, [{ workspace: "w1" }]);
    assert.deepEqual(JSON.parse(p.store.muxState.get("worktree", out.path)!).mux, "herdr");
  } finally { startDeps.serve = originalServe; p.store.close(); }
});
