// Serves the MCP tools over stdio on a helper project, as `maestro mcp` will.
// argv[2] is the project root (made by the test); MCP_TEST_ENV is the JSON env workers get.
import { join } from "node:path";
import { loadConfig } from "../../src/config/load.ts";
import { runStdio } from "../../src/mcp/server.ts";
import { staleBuildCheck } from "../../src/build-stamp.ts";
import { noneMux } from "../../src/mux/none.ts";
import { openStore } from "../../src/store/sqlite.ts";
import { RUN_ENTRY, upProbe } from "./project.ts";

const root = process.argv[2]!;
const env = JSON.parse(process.env.MCP_TEST_ENV ?? "{}") as Record<string, string>;
process.chdir(root);
const store = openStore(join(root, ".maestro", "maestro.db"));
const runsDir = join(root, ".maestro", "runs");
await runStdio(() => ({
  cfg: loadConfig(root),
  store,
  mux: noneMux({ runsDir, store }),
  probe: upProbe,
  ports: { isFree: async () => true },
  now: Date.now,
  env,
  self: [process.execPath, RUN_ENTRY],
}), undefined, undefined, undefined, process.env.MCP_TEST_STAMP_PATH ? staleBuildCheck({ path: process.env.MCP_TEST_STAMP_PATH }) : undefined);
process.exit(0);
