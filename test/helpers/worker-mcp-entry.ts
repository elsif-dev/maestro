// Serves the worker MCP tools over stdio with a short askWaitMs, for tests that need to observe
// `ask` time out to `pending` without waiting out the CLI's 50 s default.
// argv[2] is the project root (made by the test); argv[3] is the worker's token.
import { join } from "node:path";
import { runWorkerStdio } from "../../src/mcp/worker.ts";
import { openStore } from "../../src/store/sqlite.ts";

const root = process.argv[2]!;
const token = process.argv[3];
process.chdir(root);
const store = openStore(join(root, ".miestro", "miestro.db"));
await runWorkerStdio({ store, token, now: Date.now, askWaitMs: 300,
  env: Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined)) });
process.exit(0);
