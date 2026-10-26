#!/usr/bin/env node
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
} else {
  const { main } = await import("./main.ts");
  process.exitCode = await main(args, { stdout: process.stdout, stderr: process.stderr, env, cwd: process.cwd() });
}
