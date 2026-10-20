import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../../src/config/load.ts";
import type { Ctx } from "../../src/dispatch/launch.ts";
import type { HostOpts, Multiplexer } from "../../src/mux/mux.ts";
import { noneMux } from "../../src/mux/none.ts";
import type { Probe } from "../../src/routing/probe.ts";
import { openStore } from "../../src/store/sqlite.ts";
import type { Store } from "../../src/store/store.ts";
import { fakeBin, type FakeConfig } from "./fake-bin.ts";

const here = dirname(fileURLToPath(import.meta.url));
export const RUN_ENTRY = join(here, "run-entry.ts");
const FIXTURES = join(here, "..", "fixtures", "runtimes");
const projectDirs = new Set<string>();
process.on("exit", () => {
  for (const dir of projectDirs) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* Best effort at process exit. */ }
  }
});

/** A Shin fixture's bytes, e.g. fixture("claude", "success"). */
export const fixture = (runtime: string, name: string, ext = "jsonl"): string =>
  readFileSync(join(FIXTURES, runtime, `${name}.${ext}`), "utf8");

export const CONFIG = `version: 1
reference_tier: sonnet
multiplexer: none
default_timeout_min: 5
tiers:
  - name: free-local
    runtime: opencode
    models: [local/qwen]
    context: 32768
    price: {input: 0, output: 0, cache_read: 0, cache_write: 0}
  - name: free-cloud
    runtime: opencode
    models: [opencode/big-pickle, opencode/nemotron-free]
    context: 131072
    price: {input: 0, output: 0, cache_read: 0, cache_write: 0}
  - name: luna
    runtime: codex
    models: [gpt-6-luna]
    context: 200000
    price: {input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125}
  - name: sol
    runtime: codex
    models: [gpt-6-sol]
    context: 200000
    price: {input: 1, output: 5, cache_read: 0.1, cache_write: 1.25}
  - name: sonnet
    runtime: claude
    models: [claude-sonnet-5]
    context: 200000
    price: {input: 2, output: 10, cache_read: 0.2, cache_write: 2.5}
  - name: opus
    runtime: claude
    models: [claude-opus-5-5]
    context: 1000000
    price: {input: 4, output: 20, cache_read: 0.4, cache_write: 5}
roles:
  explorer:
    description: Finds code.
    access: read
    default_tier: free-cloud
    prompt: You explore.
  ts-writer:
    description: Writes TypeScript.
    access: write
    default_tier: sonnet
    prompt: You write TypeScript.
  top:
    description: Runs at the top.
    access: read
    default_tier: opus
    prompt: You review.
`;

export type Clock = { now: () => number; advance(ms: number): void };

/** A clock that starts at the real time and moves only when told. */
export function fakeClock(start = Date.now()): Clock {
  let t = start;
  return { now: () => t, advance: (ms) => void (t += ms) };
}

export const upProbe: Probe = { onPath: () => true, healthy: async () => true };

/** Make an initial commit in a test repo without depending on global git identity. */
export function commitInit(root: string): string {
  const args = ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t"];
  execFileSync("git", [...args, "add", "-A"]);
  execFileSync("git", [...args, "commit", "-qm", "init"]);
  return execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
}

export type Project = {
  root: string;
  binDir: string;
  runsDir: string;
  store: Store;
  /** (Re)writes a fake runtime binary. */
  bin(name: "claude" | "codex" | "opencode", cfg: FakeConfig): void;
  /** The JSON lines a fake recorded, one per call. */
  calls(name: string): Array<{ argv: string[]; env: Record<string, string>; cwd: string; stdin: string }>;
  ctx(over?: Partial<Ctx>): Ctx;
};

/** A temp git repo with a six-tier `.maestro/config.yml` and fake runtimes replaying the Shin fixtures. */
export function makeProject(config = CONFIG): Project {
  const root = mkdtempSync(join(tmpdir(), "maestro-proj-"));
  projectDirs.add(root);
  execFileSync("git", ["init", "-q", root]);
  mkdirSync(join(root, ".maestro", "runs"), { recursive: true });
  writeFileSync(join(root, ".maestro", "config.yml"), config);
  const binDir = join(root, "bin");
  mkdirSync(binDir);
  const runsDir = join(root, ".maestro", "runs");
  const store = openStore(join(root, ".maestro", "maestro.db"));
  const bin = (name: string, cfg: FakeConfig) => fakeBin(binDir, name, cfg);
  bin("claude", { stdout: fixture("claude", "success") });
  bin("codex", { stdout: fixture("codex", "success") });
  bin("opencode", { stdout: fixture("opencode", "success") });
  const env = {
    PATH: [binDir, dirname(process.execPath), "/usr/local/bin", "/usr/bin", "/bin"].join(":"),
    HOME: root,
    LANG: "C.UTF-8",
    CLAUDE_CODE_ENTRYPOINT: "cli",
  };
  return {
    root,
    binDir,
    runsDir,
    store,
    bin,
    calls(name) {
      const p = join(binDir, `${name}.calls`);
      if (!existsSync(p)) return [];
      return readFileSync(p, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    },
    ctx(over = {}) {
      return {
        cfg: loadConfig(root),
        store,
        mux: noneMux({ runsDir, store }),
        probe: upProbe,
        now: Date.now,
        env,
        self: [process.execPath, RUN_ENTRY],
        ...over,
      };
    },
  };
}

/** Wraps a mux and counts host calls per `<run>/<n>`. */
export function countingMux(inner: Multiplexer): Multiplexer & { hosts: string[] } {
  const hosts: string[] = [];
  return {
    name: inner.name,
    hosts,
    host(o: HostOpts) {
      hosts.push(`${o.runId}/${o.n}`);
      return inner.host(o);
    },
    alive: (r) => inner.alive(r),
    close: (r) => inner.close(r),
    label: (r, t) => inner.label(r, t),
  };
}

/** A mux that hosts nothing; `alive` answers `isAlive`. */
export function inertMux(isAlive = true): Multiplexer & { hosts: HostOpts[] } {
  const hosts: HostOpts[] = [];
  return {
    name: "none",
    hosts,
    async host(o) {
      hosts.push(o);
      return { inert: true };
    },
    alive: async () => isAlive,
    close: async () => "gone",
    label: async () => {},
  };
}

export async function until<T>(fn: () => T | undefined | false, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 20));
  }
}
