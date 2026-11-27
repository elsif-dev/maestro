import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { readBuildStamp } from "../../src/build-stamp.ts";
import { mintToken } from "../../src/inbox/tokens.ts";
import { daemonHostDefaults, ensureMcpDaemon } from "../../src/mcp/daemon-lifecycle.ts";
import { makeProject } from "../helpers/project.ts";
import { tempDir } from "../helpers/tmp.ts";

const exec = promisify(execFile);
const cli = new URL("../../src/cli/bin.ts", import.meta.url).pathname;

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return address.port;
}

// The budget covers the product's 20s cold-start wait plus the two 15s CLI calls below (#336).
test("production daemon entry starts, reuses, restarts, and accepts a controller session", { timeout: 60_000 }, async t => {
  const project = makeProject();
  const home = tempDir("maestro-mcp-e2e-home-");
  const stateDir = tempDir("maestro-mcp-e2e-state-");
  const port = await freePort();
  assert.notEqual(port, 47990);
  const env = {
    ...process.env,
    HOME: home,
    XDG_STATE_HOME: stateDir,
    MAESTRO_HOME: home,
    MAESTRO_MCP_URL: `http://127.0.0.1:${port}/mcp`,
    CLAUDE_PROJECT_DIR: project.root,
  } as Record<string, string>;
  const spawned = new Set<number>();
  const defaults = daemonHostDefaults(env);
  const firstOptions = {
    // No startupWaitMs override: a cold daemon imports the whole CLI graph, which took over 3s on CI's
    // two-vCPU runner under four concurrent test files. Use the product's own startup budget (#336).
    env, ...defaults,
    spawn: (argv: string[], logPath: string) => {
      const child = defaults.spawn(argv, logPath);
      spawned.add(child.pid);
      return child;
    },
  };
  t.after(() => {
    try {
      const record = JSON.parse(readFileSync(join(stateDir, "maestro", "mcp-daemon.json"), "utf8")) as { pid: number };
      spawned.add(record.pid);
    } catch { /* Startup may have failed before writing a record. */ }
    for (const pid of spawned) {
      try { process.kill(pid, "SIGTERM"); } catch { /* Already exited. */ }
    }
    project.store.close();
  });

  assert.equal(defaults.build, readBuildStamp() ?? "development");
  const first = await ensureMcpDaemon(firstOptions);
  assert.equal(first.started, true);
  const health = await fetch(`http://127.0.0.1:${port}/__maestro`).then(response => response.json());
  assert.deepEqual(health, { pid: first.pid, kind: "maestro-mcp-daemon", build: defaults.build });

  const reused = await ensureMcpDaemon(firstOptions);
  assert.equal(reused.pid, first.pid);
  assert.equal(reused.started, false);

  const { stdout: restartOutput } = await exec(process.execPath, [cli, "mcp", "--restart"], { cwd: project.root, env, timeout: 15_000 });
  const restarted = JSON.parse(restartOutput) as { pid: number; replaced: boolean; url: string };
  spawned.add(restarted.pid);
  assert.equal(restarted.replaced, true);
  assert.notEqual(restarted.pid, first.pid);
  assert.equal(restarted.url, first.url);
  assert.equal(defaults.isAlive(first.pid), false);
  const afterRestart = await ensureMcpDaemon(firstOptions);
  assert.equal(afterRestart.pid, restarted.pid);
  assert.equal(afterRestart.started, false);

  const token = mintToken(project.store, "e2e-controller", Date.now(), [], {
    checkout: project.root, kind: "controller", scope: "project",
  });
  const response = await fetch(first.url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
      "x-maestro-checkout": project.root,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
      protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "daemon-e2e", version: "1" },
    } }),
  });
  assert.equal(response.status, 200);
  assert.ok(response.headers.get("mcp-session-id"));
  await response.body?.cancel();

  const { stdout: headersOutput } = await exec(process.execPath, [cli, "_mcp-headers"], {
    cwd: project.root, env: { ...env, MAESTRO_MCP_CALLER: token, MAESTRO_MCP_CHECKOUT: project.root }, timeout: 15_000,
  });
  assert.deepEqual(JSON.parse(headersOutput), {
    Authorization: `Bearer ${token}`, "X-Maestro-Checkout": project.root,
  });
});
