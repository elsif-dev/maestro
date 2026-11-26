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
  cpuBusy?(): number | null;
}

type HostProbeIo = {
  readProc: (path: string) => string | null;
  loadavg: () => number[];
  freemem: () => number;
  availableParallelism: () => number;
  platform: NodeJS.Platform;
  now: () => number;
  sleepSync: (ms: number) => void;
};

const MIN_WINDOW_MS = 500;
const MAX_SAMPLE_AGE_MS = 60_000;
const BOOTSTRAP_WINDOW_MS = 250;
const syncSleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
let sharedHostProbe: HostProbe | undefined;

/** Reads host load, available memory, and usable parallelism through injectable IO. */
export function realHostProbe(io?: Partial<HostProbeIo>): HostProbe {
  if (!io && sharedHostProbe) return sharedHostProbe;
  const options = io ?? {};
  const readProc = options.readProc ?? ((path: string) => {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return null;
    }
  });
  const getLoadavg = options.loadavg ?? loadavg;
  const getFreemem = options.freemem ?? freemem;
  const getAvailableParallelism = options.availableParallelism ?? availableParallelism;
  const platform = options.platform ?? process.platform;
  const now = options.now ?? Date.now;
  const sleepSync = options.sleepSync ?? syncSleep;
  type CpuSample = { busy: number; total: number; at: number };
  let previous: CpuSample | undefined;
  let lastBusy: number | null = null;

  const readCpuSample = (): CpuSample | null => {
    let contents: string | null;
    try {
      contents = readProc("/proc/stat");
    } catch {
      return null;
    }
    const line = contents?.split(/\r?\n/).find((item) => /^cpu\s/.test(item));
    if (!line) return null;
    const fields = line.trim().split(/\s+/).slice(1).map(Number);
    if (fields.length < 8 || fields.slice(0, 8).some((value) => !Number.isSafeInteger(value) || value < 0)) return null;
    const [user, nice, system, idle, iowait, irq, softirq, steal] = fields as [number, number, number, number, number, number, number, number];
    return { busy: user + nice + system + irq + softirq + steal, total: fields.slice(0, 8).reduce((sum, value) => sum + value, 0), at: now() };
  };
  const calculateBusy = (before: CpuSample | null, after: CpuSample | null): number | null => {
    if (!before || !after) return null;
    const deltaTotal = after.total - before.total;
    const deltaBusy = after.busy - before.busy;
    if (deltaTotal <= 0 || deltaBusy < 0) return null;
    let cores: number;
    try {
      cores = getAvailableParallelism();
    } catch {
      return null;
    }
    if (!Number.isFinite(cores) || cores <= 0) return null;
    return Math.max(0, Math.min(cores, (deltaBusy / deltaTotal) * cores));
  };

  const probe: HostProbe = {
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

    cpuBusy() {
      const currentTime = now();
      if (!previous || currentTime - previous.at > MAX_SAMPLE_AGE_MS) {
        const first = readCpuSample();
        // No /proc/stat (non-Linux): report unknown without blocking the caller.
        if (!first) return lastBusy = null;
        sleepSync(BOOTSTRAP_WINDOW_MS);
        const second = readCpuSample();
        previous = second ?? undefined;
        lastBusy = calculateBusy(first, second);
        return lastBusy;
      }
      if (currentTime - previous.at < MIN_WINDOW_MS) return lastBusy;
      const next = readCpuSample();
      if (!next) return null;
      lastBusy = calculateBusy(previous, next);
      previous = next;
      return lastBusy;
    },
  };
  if (!io) sharedHostProbe = probe;
  return probe;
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
