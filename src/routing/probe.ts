import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { availableParallelism, freemem, loadavg } from "node:os";
import { delimiter, join } from "node:path";

export interface Probe {
  onPath(bin: string): boolean;
  healthy(url: string, timeoutMs: number): Promise<boolean>;
}

export interface HostProbe {
  load1(): number | null;
  freeMemBytes(): number | null;
  cores(): number;
  cpuPressure?(): number | null;
}

type HostProbeIo = {
  readProc: (path: string) => string | null;
  loadavg: () => number[];
  freemem: () => number;
  availableParallelism: () => number;
  platform: NodeJS.Platform;
};

/** Reads host load, available memory, and usable parallelism through injectable IO. */
export function realHostProbe(io: Partial<HostProbeIo> = {}): HostProbe {
  const readProc = io.readProc ?? ((path: string) => {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return null;
    }
  });
  const getLoadavg = io.loadavg ?? loadavg;
  const getFreemem = io.freemem ?? freemem;
  const getAvailableParallelism = io.availableParallelism ?? availableParallelism;
  const platform = io.platform ?? process.platform;

  return {
    load1() {
      const contents = readProc("/proc/loadavg");
      if (contents !== null) {
        const field = contents.trim().split(/\s+/)[0];
        if (!field) return null;
        const value = Number(field);
        return Number.isFinite(value) && value >= 0 ? value : null;
      }
      try {
        const value = getLoadavg()[0];
        if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || (platform === "win32" && value === 0)) return null;
        return value;
      } catch {
        return null;
      }
    },

    freeMemBytes() {
      const contents = readProc("/proc/meminfo");
      if (contents !== null) {
        const line = contents.split(/\r?\n/).find((item) => /^MemAvailable:/.test(item));
        if (!line) return null;
        const match = /^MemAvailable:\s*(\S+)\s+kB\s*$/.exec(line);
        if (!match) return null;
        const value = Number(match[1]) * 1024;
        return Number.isFinite(value) && value >= 0 ? value : null;
      }
      try {
        const value = getFreemem();
        return Number.isFinite(value) && value >= 0 ? value : null;
      } catch {
        return null;
      }
    },

    cores() {
      return getAvailableParallelism();
    },

    cpuPressure() {
      const contents = readProc("/proc/pressure/cpu");
      if (contents === null) return null;
      const line = contents.split(/\r?\n/).find((item) => /^some\s/.test(item.trim()));
      if (!line) return null;
      const match = /\bavg10=(\S+)/.exec(line);
      if (!match) return null;
      const value = Number(match[1]);
      return Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
    },
  };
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
