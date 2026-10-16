import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";

export interface Probe {
  onPath(bin: string): boolean;
  healthy(url: string, timeoutMs: number): Promise<boolean>;
}

/** Probe backed by the PATH in `env` and real HTTP. `timeoutMs` bounds the whole check, body included. */
export function realProbe(env: Record<string, string>): Probe {
  return {
    onPath(bin) {
      if (!bin || bin.includes("/")) return false;
      for (const dir of (env.PATH ?? "").split(delimiter)) {
        if (!dir) continue;
        const file = join(dir, bin);
        try {
          if (!statSync(file).isFile()) continue;
          accessSync(file, constants.X_OK);
          return true;
        } catch {
          // keep looking
        }
      }
      return false;
    },

    async healthy(url, timeoutMs) {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), timeoutMs);
      try {
        const res = await fetch(url, { signal: ctl.signal });
        // Drain the body inside the same deadline: a slow trickle must not pass.
        await res.arrayBuffer();
        return res.ok;
      } catch {
        return false;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
