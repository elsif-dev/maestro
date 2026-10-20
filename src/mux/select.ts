import { cmuxMux } from "./cmux.ts";
import { herdrMux } from "./herdr.ts";
import { noneMux } from "./none.ts";
import type { Multiplexer, MuxName } from "./mux.ts";
import type { Store } from "../store/store.ts";

/** The mux named `name`, built fresh. Shared by the CLI's context builder and by anything that must honour an attempt's own `mux` field rather than the ambient config. */
export function muxFor(name: MuxName, o: { runsDir: string; store: Store; env: Record<string, string> }): Multiplexer {
  if (name === "cmux") return cmuxMux({ env: o.env, store: o.store, now: Date.now });
  if (name === "herdr") return herdrMux({ env: o.env, store: o.store, runsDir: o.runsDir });
  return noneMux(o);
}
