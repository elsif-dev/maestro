import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../config/load.ts";
import { runsDir, type Ctx } from "../dispatch/launch.ts";
import type { Multiplexer, MuxName } from "../mux/mux.ts";
import { muxFor } from "../mux/select.ts";
import { realProbe } from "../routing/probe.ts";
import type { PortProbe } from "../ports/probe.ts";
import { openStore } from "../store/sqlite.ts";

export { muxFor };

/** Whichever entry is running: src/cli/main.ts or dist/cli/main.js. */
export const MAIN_FILE = fileURLToPath(new URL(`./main${import.meta.url.endsWith(".ts") ? ".ts" : ".js"}`, import.meta.url));
export const BIN_FILE = fileURLToPath(new URL(`./bin${import.meta.url.endsWith(".ts") ? ".ts" : ".js"}`, import.meta.url));

/** A Ctx for the project at `cwd`. `muxOverride` is a mux name (`--mux`) or a ready mux. */
export function buildCtx(cwd: string, env: Record<string, string>, muxOverride?: MuxName | Multiplexer, ports?: PortProbe): Ctx {
  const cfg = loadConfig(cwd);
  const store = openStore(join(cfg.dir, "maestro.db"));
  const o = { runsDir: runsDir(cfg), store, env };
  const mux = typeof muxOverride === "object" ? muxOverride : muxFor(muxOverride ?? cfg.multiplexer, o);
  return { cfg, store, mux, probe: realProbe(env), now: Date.now, env, self: [process.execPath, MAIN_FILE], ...(ports ? { ports } : {}) };
}
