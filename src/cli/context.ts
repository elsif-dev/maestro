import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../config/load.ts";
import { runsDir, type Ctx } from "../dispatch/launch.ts";
import { cmuxMux } from "../mux/cmux.ts";
import type { Multiplexer } from "../mux/mux.ts";
import { noneMux } from "../mux/none.ts";
import { realProbe } from "../routing/probe.ts";
import { openStore } from "../store/sqlite.ts";
import type { Store } from "../store/store.ts";

/** Whichever entry is running: src/cli/main.ts or dist/cli/main.js. */
export const MAIN_FILE = fileURLToPath(new URL(`./main${import.meta.url.endsWith(".ts") ? ".ts" : ".js"}`, import.meta.url));

/** The mux named `name`. */
export function muxFor(name: "none" | "cmux", o: { runsDir: string; store: Store; env: Record<string, string> }): Multiplexer {
  if (name === "cmux") return cmuxMux({ env: o.env, store: o.store, now: Date.now });
  return noneMux(o);
}

/** A Ctx for the project at `cwd`. `muxOverride` is a mux name (`--mux`) or a ready mux. */
export function buildCtx(cwd: string, env: Record<string, string>, muxOverride?: "none" | "cmux" | Multiplexer): Ctx {
  const cfg = loadConfig(cwd);
  const store = openStore(join(cfg.dir, "miestro.db"));
  const o = { runsDir: runsDir(cfg), store, env };
  const mux = typeof muxOverride === "object" ? muxOverride : muxFor(muxOverride ?? cfg.multiplexer, o);
  return { cfg, store, mux, probe: realProbe(env), now: Date.now, env, self: [process.execPath, MAIN_FILE] };
}
