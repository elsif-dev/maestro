import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { makeProject } from "../helpers/project.ts";
import { tempDir } from "../helpers/tmp.ts";
import { makeWorkspaceFixture } from "../helpers/workspace-fixture.ts";

const MAIN = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "cli", "main.ts");

// The real `maestro mcp` entry (not the mcp-entry.ts test harness, which eagerly requires a
// config.yml at its own root). Its server boots against `p.root`'s valid config, same as any
// other controller session; the fixture workspace this test targets never gets a config.yml of
// its own, since the whole point is that detection must work before one exists there.
class Client {
  child: ChildProcessWithoutNullStreams; n = 0; pending = new Map<number, (v: any) => void>();
  constructor(root: string, env: Record<string, string>) {
    this.child = spawn(process.execPath, [MAIN, "mcp"], { cwd: root, env, stdio: ["pipe", "pipe", "pipe"] });
    let b = "";
    this.child.stdout.on("data", (d) => { b += d; for (let i; (i = b.indexOf("\n")) >= 0;) { const m = JSON.parse(b.slice(0, i)); b = b.slice(i + 1); this.pending.get(m.id)?.(m); } });
  }
  req(method: string, params: unknown) { const id = ++this.n; return new Promise<any>((r) => { this.pending.set(id, r); this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); }); }
  async init() { await this.req("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } }); this.child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n'); }
  call(name: string, args: unknown) { return this.req("tools/call", { name, arguments: args }); }
  close() { return new Promise<void>((r) => { this.child.once("exit", () => r()); this.child.stdin.end(); }); }
}

// S18: workspace_detect, workspace_clone, workspace_validate_docs_home, and workspace_commit
// are registered MCP tools and return the same shapes as their CLI/core counterparts.
//
// Fix-round note: the MCP server's own ctx/config is loaded from its own cwd (here, a plain
// maestro project with a valid config.yml), which is NOT the workspace directory being detected
// — a brand-new *-workspace has no .maestro/config.yml of its own yet. Each workspace_* call
// below therefore takes an explicit `cwd` argument naming the workspace directory, the same
// convention `signoff_open`/`relink_worktree` already use for "act on a directory other than
// the server's own" (src/mcp/tools.ts, #387). If Task 7 does not add a `cwd` input to these four
// tools, this test (and the architecture.md Interfaces section) needs updating to match — flag
// this to the controller before building Task 7.
test("S18 workspace_* MCP tools are registered and return DetectResult/CommitResult shapes for an explicit cwd", async () => {
  const server = makeProject();
  const fixture = makeWorkspaceFixture();
  assert.equal(existsSync(join(fixture.workspace, ".maestro", "config.yml")), false, "the target workspace has no config.yml of its own");

  // workspace_commit passes the server's own ctx.env straight through to git (no Maestro-authored
  // fallback identity — that would misattribute a real user's commit); give the spawned server a
  // committer identity the same way test/worktree/worktree.test.ts's repo() helper does.
  const env = { ...server.ctx().env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
  const c = new Client(server.root, env);
  try {
    await c.init();
    const listed = await c.req("tools/list", {});
    const names = listed.result.tools.map((t: { name: string }) => t.name);
    for (const name of ["workspace_detect", "workspace_clone", "workspace_validate_docs_home", "workspace_commit"]) {
      assert.ok(names.includes(name), `${name} must be registered`);
    }
    const detectTool = listed.result.tools.find((t: { name: string }) => t.name === "workspace_detect");
    assert.ok(detectTool?.inputSchema?.properties?.cwd, "workspace_detect must accept an explicit cwd to target a directory other than the server's own");

    const detected = await c.call("workspace_detect", { cwd: fixture.workspace });
    assert.equal(detected.result.isError, undefined, JSON.stringify(detected));
    const detectResult = detected.result.structuredContent;
    assert.deepEqual(detectResult.skipped, ["services/notes"]);
    assert.deepEqual(detectResult.services.map((s: { path: string }) => s.path).sort(), ["services/api", "services/shared", "services/web", "services/worker"]);

    const validated = await c.call("workspace_validate_docs_home", { cwd: fixture.workspace, path: join(fixture.workspace, "docs") });
    assert.deepEqual(validated.result.structuredContent, { ok: true });

    const rejected = await c.call("workspace_validate_docs_home", { path: tempDir("maestro-not-a-repo-") });
    assert.equal(rejected.result.structuredContent.ok, false);

    const committed = await c.call("workspace_commit", {
      cwd: fixture.workspace,
      plan: { services: [{ path: "services/api", include: true }], docsHome: join(fixture.workspace, "docs") },
    });
    assert.equal(committed.result.isError, undefined, JSON.stringify(committed));
    assert.ok(committed.result.structuredContent.commitSha);
    assert.ok(committed.result.structuredContent.linked.includes("services/api"));

    const cloned = await c.call("workspace_clone", { cwd: fixture.workspace, url: fixture.cloneUrl });
    assert.equal(cloned.result.isError, undefined, JSON.stringify(cloned));
    assert.equal(cloned.result.structuredContent.path, join(fixture.workspace, "services", "billing"));
  } finally {
    await c.close();
  }
});

// Fix-round: a Claude session started directly in a fresh *-workspace directory has no
// .maestro/config.yml of its own at the MCP server's own cwd either, so getCtx() throws
// ConfigError for every tool call — exactly like the existing "serves bug-report tools without
// config" test (test/cli/mcp.test.ts). workspace_clone/workspace_commit must still work by
// falling back to the server's raw, config-independent environment (the same `bugEnv` pathway
// bug_report_* already uses), not getCtx().env.
test("workspace_detect and workspace_commit work when the server's own cwd has no .maestro/config.yml", async () => {
  const server = makeProject();
  const fixture = makeWorkspaceFixture();
  const env = { ...server.ctx().env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
  rmSync(join(server.root, ".maestro", "config.yml"));
  const c = new Client(server.root, env);
  try {
    await c.init();
    const detected = await c.call("workspace_detect", { cwd: fixture.workspace });
    assert.equal(detected.result.isError, undefined, JSON.stringify(detected));
    assert.deepEqual(detected.result.structuredContent.skipped, ["services/notes"]);

    const committed = await c.call("workspace_commit", {
      cwd: fixture.workspace,
      plan: { services: [{ path: "services/api", include: true }], docsHome: join(fixture.workspace, "docs") },
    });
    assert.equal(committed.result.isError, undefined, JSON.stringify(committed));
    assert.ok(committed.result.structuredContent.commitSha);
    assert.ok(committed.result.structuredContent.linked.includes("services/api"));
  } finally {
    await c.close();
  }
});

// Reviewer bounce: a relative `cwd` (e.g. the MCP server's own fallback "." when the caller
// omits it, or an explicit relative value) must resolve against the server's own cwd, not the
// spawned process's cwd by accident — and detect() must then return an absolute docsHome, never
// a relative one built off the raw argument.
test("workspace_detect resolves a relative cwd against the server's own cwd, yielding an absolute docsHome", async () => {
  const server = makeProject();
  const fixture = makeWorkspaceFixture();
  const env = server.ctx().env;
  const c = new Client(server.root, env);
  try {
    await c.init();
    const relativeCwd = relative(server.root, fixture.workspace);
    const detected = await c.call("workspace_detect", { cwd: relativeCwd });
    assert.equal(detected.result.isError, undefined, JSON.stringify(detected));
    const detectResult = detected.result.structuredContent;
    assert.deepEqual(detectResult.skipped, ["services/notes"]);
    assert.equal(detectResult.docsHome, join(fixture.workspace, "docs"));
    assert.equal(detectResult.docsHome.startsWith("/"), true, "docsHome must be absolute even from a relative cwd");
  } finally {
    await c.close();
  }
});

// Fix-round: workspace_validate_docs_home must resolve a relative `path` against the explicit
// `cwd` argument it was given, not the MCP server's own cwd/process.cwd(). Root the server at a
// plain, non-git temp directory so the two bases disagree on whether the same relative path is
// a valid docs home at all.
test("workspace_validate_docs_home resolves a relative path against the given cwd, not the server's own", async () => {
  const bareRoot = tempDir("maestro-non-git-root-");
  const fixture = makeWorkspaceFixture();
  const server = makeProject();
  const c = new Client(bareRoot, server.ctx().env);
  try {
    await c.init();
    const validated = await c.call("workspace_validate_docs_home", { cwd: fixture.workspace, path: "docs" });
    assert.deepEqual(validated.result.structuredContent, { ok: true }, JSON.stringify(validated));

    const rejected = await c.call("workspace_validate_docs_home", { path: "docs" });
    assert.equal(rejected.result.structuredContent.ok, false, JSON.stringify(rejected));
  } finally {
    await c.close();
  }
});
