import type { Multiplexer, Notice } from "../../src/mux/mux.ts";
import type { Probe } from "../../src/routing/probe.ts";
import { makeProject, fakeClock, CONFIG, type Clock } from "./project.ts";
import { join } from "node:path";
import { openStore } from "../../src/store/sqlite.ts";
import type { Store } from "../../src/store/store.ts";
import { tempDir } from "./tmp.ts";

export function openQueueFileStore(prefix = "maestro-queue-fake-") {
  const dir = tempDir(prefix);
  const dbPath = join(dir, "maestro.db");
  let store: Store = openStore(dbPath);
  return {
    dir,
    dbPath,
    get store() { return store; },
    close() { store.close(); },
    reopen() { store.close(); store = openStore(dbPath); return store; },
  };
}

export type FakeProbe = Probe & {
  setProcess(pid: number, start: number, state: "alive" | "dead" | "unknown"): void;
  process(pid: number, start: number): "alive" | "dead" | "unknown";
};

export type FakeMux = Multiplexer & { notices: Notice[]; setLiveness(value: boolean | "unknown"): void };

export function createFakeQueue(opts: { now?: () => number; probe?: FakeProbe; mux?: FakeMux } = {}) {
  const p = makeProject(CONFIG + "issue_tracker: {kind: github, repo: o/r}\n");
  const clock: Clock = fakeClock(opts.now?.() ?? 1_000);
  if (opts.now) {
    const start = opts.now();
    let current = start;
    clock.now = () => current;
    clock.advance = (ms) => { current += ms; };
  }
  const processes = new Map<string, "alive" | "dead" | "unknown">();
  const probe: FakeProbe = opts.probe ?? Object.assign({
    onPath: () => true,
    healthy: async () => true,
    setProcess(pid: number, start: number, state: "alive" | "dead" | "unknown") { processes.set(`${pid}:${start}`, state); },
    process(pid: number, start: number) { return processes.get(`${pid}:${start}`) ?? "unknown"; },
  });
  const notices: Notice[] = [];
  let liveness: boolean | "unknown" = true;
  const mux: FakeMux = opts.mux ?? {
    name: "none", capabilities: new Set(), notices,
    async host() { return undefined; },
    async alive() { if (liveness === "unknown") throw new Error("liveness unknown"); return liveness; },
    async close() { return "gone"; },
    async label() {},
    async notify(_ref, notice) { notices.push(notice); },
    setLiveness(value) { liveness = value; },
  };
  return { store: p.store, cfg: p.ctx().cfg, clock, probe, mux, close: () => p.store.close() };
}
