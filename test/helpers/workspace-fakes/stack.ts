import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { LeaseDeps } from "../../../src/lease/db.ts";
import { createExplicitLeaseService, type ExplicitServiceDeps, type OwnerIdentity } from "../../../src/lease/explicit.ts";
import type { HistoryReader } from "../../../src/lease/size.ts";
import { fakeClock, type Clock } from "../project.ts";
import { tempDir } from "../tmp.ts";

/** Fake stack recipe + command runner for F9/F10's service start/stop/health seam. */
export type StackRecipe = { start: string; stop: string; health: string };
export type CommandRunner = { run(command: string, opts: { cwd: string; env: Record<string, string> }): Promise<{ exitCode: number; stdout: string }> };

export function createFakeRecipe(opts: { healthyAfter: number; startExit?: number }): {
  recipe: StackRecipe;
  runner: CommandRunner;
  calls: Array<{ command: string; cwd: string; env: Record<string, string> }>;
  running(worktree: string): boolean;
} {
  const recipe: StackRecipe = { start: "fake-start", stop: "fake-stop", health: "fake-health" };
  const calls: Array<{ command: string; cwd: string; env: Record<string, string> }> = [];
  const runningWorktrees = new Set<string>();
  const healthPolls = new Map<string, number>();

  const runner: CommandRunner = {
    async run(command, { cwd, env }) {
      calls.push({ command, cwd, env });
      if (command === recipe.start) {
        runningWorktrees.add(cwd);
        healthPolls.set(cwd, 0);
        return { exitCode: opts.startExit ?? 0, stdout: "" };
      }
      if (command === recipe.stop) {
        runningWorktrees.delete(cwd);
        healthPolls.delete(cwd);
        return { exitCode: 0, stdout: "" };
      }
      if (command === recipe.health) {
        if (!runningWorktrees.has(cwd)) return { exitCode: 1, stdout: "" };
        const polls = healthPolls.get(cwd) ?? 0;
        healthPolls.set(cwd, polls + 1);
        return { exitCode: polls >= opts.healthyAfter ? 0 : 1, stdout: "" };
      }
      throw new Error(`fake recipe runner: unknown command ${command}`);
    },
  };

  return { recipe, runner, calls, running: (worktree) => runningWorktrees.has(worktree) };
}

const noHistory: HistoryReader = () => [];

/** Wraps the existing explicit lease service (src/lease/explicit.ts) over a temp leases.db. */
export function createFakeLeaseGate(opts: { holder?: { pid: number; start: string; bootId: string }; checkout?: string; cap?: number; maxWaitS?: number } = {}): {
  service: ReturnType<typeof createExplicitLeaseService>;
  clock: Clock;
  dbPath: string;
  /** Ids of this owner's explicit leases in the `granted` state only; a queued lease is not held. */
  held(): number[];
} {
  const root = tempDir("maestro-fake-lease-gate-");
  const home = join(root, "home");
  mkdirSync(join(home, ".maestro"), { recursive: true, mode: 0o700 });
  const dbPath = join(home, ".maestro", "leases.db");
  const clock = fakeClock(1_000);
  const holder = opts.holder ?? { pid: 501, start: "start-501", bootId: "boot-fake" };
  const leaseDeps: LeaseDeps = {
    env: { HOME: home },
    homedir: () => home,
    now: clock.now,
    procStart: (pid) => (pid === holder.pid ? holder.start : null),
    bootId: () => holder.bootId,
    readMounts: () => "rootfs / ext4 rw 0 0\n",
    hostProbe: { load1: () => 0, freeMemBytes: () => 8 * 1024 ** 3, cores: () => 24 },
  };
  const owner: OwnerIdentity = { ownerKey: "fake-owner", checkout: opts.checkout ?? "/fake/checkout", runId: null, attemptN: null, holder };
  const deps: ExplicitServiceDeps = {
    dbPath, leaseDeps, cap: opts.cap, maxWaitS: opts.maxWaitS, sizeReader: noHistory,
    resolveOwner: () => owner,
  };
  const service = createExplicitLeaseService(deps);

  function held(): number[] {
    if (!existsSync(dbPath)) return [];
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db.prepare("SELECT id FROM lease WHERE kind = 'explicit' AND state = 'granted' AND owner_key = ? ORDER BY id").all(owner.ownerKey) as Array<{ id: number }>;
      return rows.map((row) => row.id);
    } finally {
      db.close();
    }
  }

  return { service, clock, dbPath, held };
}

/** Pure in-memory stack supervisor seam for F9/F10 features. */
export type StackSupervisor = {
  ensure(input: { service: string; worktree: string }): Promise<{ ports: Record<string, number>; leaseId: number }>;
  stop(input: { service: string; worktree: string }): Promise<void>;
  idleTick(nowMs: number): void;
};

export function createFakeStackSupervisor(opts: { failEnsure?: (input: { service: string; worktree: string }) => string | undefined } = {}): {
  supervisor: StackSupervisor;
  calls: Array<{ method: string; args: unknown }>;
} {
  let nextPort = 20000;
  let nextLeaseId = 1;
  const portsByKey = new Map<string, Record<string, number>>();
  const calls: Array<{ method: string; args: unknown }> = [];
  const key = (input: { service: string; worktree: string }) => `${input.worktree}:${input.service}`;

  const supervisor: StackSupervisor = {
    async ensure(input) {
      calls.push({ method: "ensure", args: input });
      const failure = opts.failEnsure?.(input);
      if (failure) throw new Error(failure);
      let ports = portsByKey.get(key(input));
      if (!ports) {
        ports = { [input.service]: nextPort++ };
        portsByKey.set(key(input), ports);
      }
      return { ports, leaseId: nextLeaseId++ };
    },
    async stop(input) {
      calls.push({ method: "stop", args: input });
      portsByKey.delete(key(input));
    },
    idleTick(nowMs) {
      calls.push({ method: "idleTick", args: { nowMs } });
    },
  };

  return { supervisor, calls };
}
