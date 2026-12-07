#!/usr/bin/env node
import { fileURLToPath } from "node:url";
// The package's bin. `_inbox-pending` runs from agent hooks on every tool call, so it
// skips main.ts and its import graph (MCP SDK, zod, yaml); everything else goes to main.
// Bootstrap: like main.ts's, one of the places the CLI reads process.env.
const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined));
const args = process.argv.slice(2);
if (args[0] === "_tool-guard") {
  const { runToolGuard } = await import("../runtimes/tool-guard.ts");
  process.exitCode = await runToolGuard(args.slice(1), process.stdin.isTTY ? (async function* () {})() : process.stdin, process.stdout);
} else if (args[0] === "_host-guard") {
  const { runHostGuard } = await import("../runtimes/host-guard.ts");
  process.exitCode = await runHostGuard(args.slice(1), process.stdin.isTTY ? (async function* () {})() : process.stdin, process.stdout);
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
  const { daemonHostDefaults, ensureMcpDaemon } = await import("../mcp/daemon-lifecycle.ts");
  const { runMcpHeaders, projectDirFromArgs } = await import("../mcp/headers-helper.ts");
  const { claudeConfigDir } = await import("../config/home.ts");
  const host = daemonHostDefaults(env);
  const healthy = async (url: string) => {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(2_000) });
      return response.ok;
    } catch { return false; }
  };
  try {
    const result = await runMcpHeaders({
      env, cwd: process.cwd(), projectDir: projectDirFromArgs(args.slice(1)), configDir: claudeConfigDir(env) ?? "", parentPid: process.ppid,
      stateDir: host.stateDir, port: host.port, build: host.build, clock: host.clock, healthy,
      ensure: (input) => ensureMcpDaemon({ env: input.env, ...host }),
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
