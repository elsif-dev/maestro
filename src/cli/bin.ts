#!/usr/bin/env node
import { spawn } from "node:child_process";
import { openSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
// The package's bin. `_inbox-pending` runs from agent hooks on every tool call, so it
// skips main.ts and its import graph (MCP SDK, zod, yaml); everything else goes to main.
// Bootstrap: like main.ts's, one of the places the CLI reads process.env.
const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined));
const args = process.argv.slice(2);
if (args[0] === "_tool-guard") {
  const { runToolGuard } = await import("../runtimes/tool-guard.ts");
  process.exitCode = await runToolGuard(args.slice(1), process.stdin.isTTY ? (async function* () {})() : process.stdin, process.stdout);
} else if (args[0] === "_inbox-pending") {
  const { runInboxPending } = await import("../inbox/nudge-cli.ts");
  // Hooks pipe their JSON in; a terminal would wait forever, so it reads as empty.
  const stdin = process.stdin.isTTY ? (async function* () {})() : process.stdin;
  process.exitCode = await runInboxPending(args.slice(1), { stdout: process.stdout, stdin, env, cwd: process.cwd() });
} else if (args[0] === "_lease-hook") {
  const { runLeaseHook } = await import("../lease/hook.ts");
  const stdin = process.stdin.isTTY ? "" : await new Promise<string>((resolve) => {
    let payload = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", chunk => { payload += chunk; });
    process.stdin.on("end", () => resolve(payload));
    process.stdin.resume();
  });
  const result = runLeaseHook({ payload: stdin, stdin, stdout: process.stdout, stderr: process.stderr, cwd: process.cwd(), env, scriptPath: fileURLToPath(import.meta.url) });
  process.exitCode = result.exitCode;
} else if (args[0] === "_mcp-headers") {
  // Imports only daemon-lifecycle.ts and headers-helper.ts (and their light deps), never main.ts or daemon.ts's MCP SDK import.
  const { ensureMcpDaemon } = await import("../mcp/daemon-lifecycle.ts");
  const { runMcpHeaders } = await import("../mcp/headers-helper.ts");
  const { readBuildStamp } = await import("../build-stamp.ts");
  const { claudeConfigDir } = await import("../config/home.ts");
  const daemonSpawn = (argv: string[], logPath: string): { pid: number } => {
    const fd = openSync(logPath, "a");
    const child = spawn(argv[0]!, argv.slice(1), { detached: true, stdio: ["ignore", fd, fd] });
    child.unref();
    return { pid: child.pid! };
  };
  const daemonIsAlive = (pid: number): boolean => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  };
  const daemonKill = (pid: number, sig: NodeJS.Signals): void => { process.kill(pid, sig); };
  const port = (() => {
    const parsed = env.MAESTRO_MCP_URL ? Number(new URL(env.MAESTRO_MCP_URL).port) : NaN;
    return Number.isInteger(parsed) && parsed > 0 ? parsed : 47990;
  })();
  const stateDir = env.XDG_STATE_HOME ?? join(env.HOME ?? homedir(), ".local", "state");
  const clock = { now: () => Date.now(), sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)) };
  const healthy = async (url: string) => {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(2_000) });
      return response.ok;
    } catch { return false; }
  };
  try {
    const result = await runMcpHeaders({
      env, cwd: process.cwd(), configDir: claudeConfigDir(env) ?? "", parentPid: process.ppid, clock,
      stateDir, port, build: readBuildStamp() ?? "development", healthy,
      ensure: (input) => ensureMcpDaemon({ env: input.env, stateDir: input.stateDir, port: input.port, build: input.build, clock: input.clock, spawn: daemonSpawn, isAlive: daemonIsAlive, kill: daemonKill }),
    });
    process.stdout.write(JSON.stringify(result.headers));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
} else {
  const { main } = await import("./main.ts");
  process.exitCode = await main(args, { stdout: process.stdout, stderr: process.stderr, env, cwd: process.cwd() });
}
