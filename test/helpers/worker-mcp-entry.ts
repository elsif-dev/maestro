// Serves the worker MCP tools over stdio with a short askWaitMs, for tests that need to observe
// `ask` time out to `pending` without waiting out the CLI's 50 s default.
// argv[2] is the project root (made by the test); argv[3] is the worker's token.
import { join } from "node:path";
import { runWorkerStdio } from "../../src/mcp/worker.ts";
import { loadConfig } from "../../src/config/load.ts";
import { noneMux } from "../../src/mux/none.ts";
import { openStore } from "../../src/store/sqlite.ts";
import { RUN_ENTRY, fakeServeHost, upProbe } from "./project.ts";

const root = process.argv[2]!;
const token = process.argv[3];
process.chdir(root);
const store = openStore(join(root, ".maestro", "maestro.db"));
const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined));
const runsDir = join(root, ".maestro", "runs");
await runWorkerStdio({ store, token, now: Date.now, askWaitMs: 300,
  env, ctx: { cfg: loadConfig(root, env), store, mux: noneMux({ runsDir, store }), probe: upProbe,
    now: Date.now, env, self: [process.execPath, RUN_ENTRY], serveHost: fakeServeHost(env.MAESTRO_TEST_SERVE_HOST_REGISTRY) } });
process.exit(0);
