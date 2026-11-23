import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { mintToken } from "../../src/inbox/tokens.ts";
import { controllerOwnerKey } from "../../src/lease/controller-owner.ts";
import { projectDirFromArgs, runMcpHeaders } from "../../src/mcp/headers-helper.ts";
import { resolveDaemonMainEntry } from "../../src/mcp/daemon-lifecycle.ts";
import { makeProject } from "../helpers/project.ts";
import { tempDir } from "../helpers/tmp.ts";

test("daemon entry follows the source or built module extension", () => {
  assert.equal(resolveDaemonMainEntry("file:///app/src/mcp/daemon-lifecycle.ts"), "/app/src/cli/main.ts");
  assert.equal(resolveDaemonMainEntry("file:///app/dist/mcp/daemon-lifecycle.js"), "/app/dist/cli/main.js");
});

test("headers helper reads only env names Claude forwards to helpers", () => {
  const source = readFileSync(fileURLToPath(new URL("../../src/mcp/headers-helper.ts", import.meta.url)), "utf8");
  const names = [...source.matchAll(/\b(?:o|ctx)\.env\.([A-Z][A-Z0-9_]*)\b/g)].map(match => match[1]!);
  assert.ok(names.includes("MAESTRO_MCP_CALLER"));
  assert.ok(names.includes("MAESTRO_MCP_CHECKOUT"));
  assert.ok(names.includes("MAESTRO_MCP_URL"));
  for (const name of names) assert.doesNotMatch(name, /TOKEN|SECRET|PASSWORD|KEY|AUTH/i);
});

test("_mcp-headers fast path has no main, daemon, serve server, or MCP SDK imports", () => {
  const bin = readFileSync(fileURLToPath(new URL("../../src/cli/bin.ts", import.meta.url)), "utf8");
  const arm = bin.split('args[0] === "_mcp-headers"')[1]?.split("} else {")[0];
  assert.ok(arm, "bin must have a dedicated headers arm");
  assert.match(arm, /import\("\.\.\/mcp\/headers-helper\.ts"\)/);
  assert.match(arm, /import\("\.\.\/mcp\/daemon-lifecycle\.ts"\)/);
  assert.match(arm, /projectDir: projectDirFromArgs\(args\.slice\(1\)\)/, "fast path forwards --project to the helper");
  assert.doesNotMatch(arm, /import\("\.\/main\.ts"\)/);

  const visited = new Set<string>();
  const visit = (path: string) => {
    if (visited.has(path)) return;
    visited.add(path);
    const source = readFileSync(path, "utf8");
    const follow = (specifier: string) => {
      assert.ok(!specifier.startsWith("@modelcontextprotocol/server"), `${path} imports ${specifier}`);
      if (!specifier.startsWith(".")) return;
      const target = resolve(dirname(path), specifier);
      assert.ok(!/[\\/](?:cli[\\/]main|mcp[\\/]daemon|serve[\\/]server)\.(?:ts|js)$/.test(target), `${path} imports ${target}`);
      visit(target);
    };
    for (const match of source.matchAll(/(?:^|\n)\s*(?:import|export)\s+(?!type\b)(?:[^;]*?\sfrom\s*)?["']([^"']+)["']|\bimport\(["']([^"']+)["']\)/g))
      follow(match[1] ?? match[2]!);
  };
  visit(fileURLToPath(new URL("../../src/mcp/headers-helper.ts", import.meta.url)));
  visit(fileURLToPath(new URL("../../src/mcp/daemon-lifecycle.ts", import.meta.url)));
});

test("--project accepts expanded paths with spaces and falls back when empty", () => {
  assert.equal(projectDirFromArgs(["--project", "/some/project with spaces"]), "/some/project with spaces");
  assert.equal(projectDirFromArgs(["--project", "/some/project", "with", "spaces"]), "/some/project with spaces");
  assert.equal(projectDirFromArgs(["--project"]), undefined);
  assert.equal(projectDirFromArgs(["--project", ""]), undefined);
  assert.equal(projectDirFromArgs([]), undefined);
});

test("explicit project wins over Claude's project env and helper cwd", async () => {
  const f = fixture();
  const other = tempDir("maestro-header-other-");
  const result = await runMcpHeaders({ ...f.options, cwd: other, projectDir: f.project.root,
    env: { CLAUDE_PROJECT_DIR: other } });
  assert.equal(result.headers["X-Maestro-Checkout"], f.project.root);
});

test("plain helper succeeds from a non-checkout cwd when --project points to a checkout", async () => {
  const f = fixture();
  const pluginDir = tempDir("maestro-header-plugin-");
  const result = await runMcpHeaders({ ...f.options, cwd: pluginDir, projectDir: f.project.root, env: {} });
  assert.equal(result.headers["X-Maestro-Checkout"], f.project.root);
  assert.match(result.headers.Authorization, /^Bearer [0-9a-f]{64}$/);
});

function fixture() {
  const project = makeProject();
  const configDir = tempDir("maestro-header-config-");
  const stateDir = tempDir("maestro-header-state-");
  let now = 1_000;
  const clock = { now: () => now, sleep: async (ms: number) => { now += ms; }, advance: (ms: number) => { now += ms; } };
  const ensure = async () => ({ url: "http://127.0.0.1:47990/mcp", port: 47990, pid: 9001, started: true });
  const healthy = async () => true;
  const options = { cwd: project.root, configDir, parentPid: 4101, clock, stateDir, port: 47990, build: "test", ensure, healthy };
  const token = (runId: string) => (mintToken as (...args: unknown[]) => string)(project.store, runId, now, [],
    { checkout: project.root, kind: "controller", scope: "project" });
  const row = (runId: string) => {
    const db = new DatabaseSync(join(project.root, ".maestro", "maestro.db"));
    try {
      return db.prepare("SELECT checkout, kind, scope, session_id, holder FROM tokens WHERE run_id = ?").get(runId) as
        { checkout: string; kind: string; scope: string; session_id: string | null; holder: string | null } | undefined;
    } finally { db.close(); }
  };
  const session = (pid: number, sessionId: string) => {
    mkdirSync(join(configDir, "sessions"), { recursive: true });
    writeFileSync(join(configDir, "sessions", `${pid}.json`), JSON.stringify({ pid, sessionId }));
  };
  return { project, options, token, row, session, clock };
}

test("S13: an 8s helper timeout leaves a 15s daemon startup alive for retry", async () => {
  const f = fixture();
  const token = f.token("slow-controller");
  let starts = 0;
  let kills = 0;
  const ensure = async () => { starts++; return { url: "http://127.0.0.1:47990/mcp", port: 47990, pid: 9001, started: starts === 1 }; };
  const healthy = async () => f.clock.now() >= 16_000;
  const env = { MAESTRO_MCP_CALLER: token, MAESTRO_MCP_CHECKOUT: f.project.root };
  const first = await Promise.allSettled([runMcpHeaders({ ...f.options, env, ensure, healthy, kill: () => { kills++; } })]);
  assert.equal(first[0]?.status, "rejected");
  assert.ok(f.clock.now() >= 8_000, "helper must poll while startup is still in progress");
  assert.ok(f.clock.now() <= 9_000, "helper must stop polling within 8s");
  assert.equal(kills, 0, "helper must never cancel the spawner's child");
  f.clock.advance(7_000);
  const retry = await runMcpHeaders({ ...f.options, env, ensure, healthy, kill: () => { kills++; } });
  assert.equal(retry.headers.Authorization, `Bearer ${token}`);
  assert.ok(starts >= 2, "each connection checks daemon health");
  assert.equal(kills, 0);
});

test("S14: launcher headers are echoed and the persisted session id refreshes each time", async () => {
  const f = fixture();
  const token = f.token("launcher");
  const env = { MAESTRO_MCP_CALLER: token, MAESTRO_MCP_CHECKOUT: f.project.root };
  f.session(4101, "first");
  const first = await runMcpHeaders({ ...f.options, env });
  assert.deepEqual(first.headers, { Authorization: `Bearer ${token}`, "X-Maestro-Checkout": f.project.root });
  assert.equal(f.row("launcher")?.session_id, "first");
  f.session(4101, "second");
  await runMcpHeaders({ ...f.options, env });
  assert.equal(f.row("launcher")?.session_id, "second");
});

test("S15: plain session starts daemon and persists a project-scoped controller token", async () => {
  const f = fixture();
  let ensures = 0;
  const result = await runMcpHeaders({ ...f.options, env: { CLAUDE_PROJECT_DIR: f.project.root },
    ensure: async (o) => { ensures++; assert.equal(o.port, 47990); return f.options.ensure(); } });
  assert.equal(ensures, 1);
  assert.equal(result.headers["X-Maestro-Checkout"], f.project.root);
  assert.match(result.headers.Authorization, /^Bearer [0-9a-f]{64}$/);
  const db = new DatabaseSync(join(f.project.root, ".maestro", "maestro.db"));
  try {
    const rows = db.prepare("SELECT checkout, kind, scope FROM tokens").all() as Array<{ checkout: string; kind: string; scope: string }>;
    assert.deepEqual(rows.map((row) => ({ ...row })), [{ checkout: f.project.root, kind: "controller", scope: "project" }]);
  } finally { db.close(); }
});

test("S16: new Claude parent pid changes the persisted lease owner identity", async () => {
  const f = fixture();
  const token = f.token("restart");
  const env = { MAESTRO_MCP_CALLER: token, MAESTRO_MCP_CHECKOUT: f.project.root };
  f.session(4101, "first");
  f.session(4202, "second");
  await runMcpHeaders({ ...f.options, env });
  const dbPath = join(f.project.root, ".maestro", "maestro.db");
  const firstId = f.row("restart")?.session_id;
  assert.equal(firstId, "first");
  const firstKey = controllerOwnerKey(dbPath, { sessionId: firstId }, f.project.root);
  await runMcpHeaders({ ...f.options, env, parentPid: 4202 });
  const secondId = f.row("restart")?.session_id;
  assert.equal(secondId, "second");
  const secondKey = controllerOwnerKey(dbPath, { sessionId: secondId }, f.project.root);
  assert.notEqual(firstKey, secondKey);
});

test("S32: helper parent identity is written onto a launcher-minted token row", async () => {
  const f = fixture();
  const token = f.token("helper-parent");
  f.session(5101, "from-helper-parent");
  await runMcpHeaders({ ...f.options, env: { MAESTRO_MCP_CALLER: token, MAESTRO_MCP_CHECKOUT: f.project.root }, parentPid: 5101 });
  assert.equal(f.row("helper-parent")?.session_id, "from-helper-parent");
});

test("#307: a session-identified token also records the live Claude holder so the daemon can grant leases", async () => {
  const f = fixture();
  const token = f.token("with-holder");
  f.session(process.pid, "session-307");
  await runMcpHeaders({ ...f.options, env: { MAESTRO_MCP_CALLER: token, MAESTRO_MCP_CHECKOUT: f.project.root }, parentPid: process.pid });
  assert.equal(f.row("with-holder")?.session_id, "session-307");
  const holder = JSON.parse(f.row("with-holder")?.holder ?? "null") as { pid: number } | null;
  assert.equal(holder?.pid, process.pid);
});
