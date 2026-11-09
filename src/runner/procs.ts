import { readFileSync } from "node:fs";
import type { Store } from "../store/store.ts";

/** Field 22 (starttime, clock ticks since boot) of /proc/<pid>/stat, or null when the process is gone. */
export function procStart(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // comm (field 2) may contain spaces and parens; fields resume after the last ')'.
    const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return rest[19] ?? null; // field 3 is rest[0], so field 22 is rest[19]
  } catch {
    return null;
  }
}

/** Linux boot identity, or null when the kernel does not expose it. */
export function bootId(): string | null {
  try {
    return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || null;
  } catch {
    return null;
  }
}

/** Signals a process group, but only when the leader's start time still equals `expectStart`. */
export function signalGroup(pgid: number, sig: NodeJS.Signals, expectStart: string): boolean {
  if (procStart(pgid) !== expectStart) return false;
  try {
    process.kill(-pgid, sig);
    return true;
  } catch {
    return false;
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const STOP_EXIT_CODE = 137;

/**
 * Requests a stop: records stop_requested_at/stop_reason (first request wins),
 * sends TERM to the group, KILL after 1 s, and writes the exit itself after 2 s
 * if the runner has not. Never signals unless the recorded pid start time matches.
 */
export async function stopAttempt(store: Store, runId: string, n: number, reason: string, now: () => number): Promise<void> {
  const t0 = Date.now();
  const a = store.tx(() => {
    const cur = store.getAttempt(runId, n);
    if (cur && cur.exit_code === undefined) {
      store.casAttempt(runId, n, { stop_requested_at: undefined }, { stop_requested_at: now(), stop_reason: reason });
    }
    return store.getAttempt(runId, n);
  });
  if (!a || a.exit_code !== undefined) return;

  const pgid = a.pgid ?? a.pid;
  const start = a.pid_start === undefined ? undefined : String(a.pid_start);
  const visible = pgid !== undefined && start !== undefined;
  const exited = () => store.getAttempt(runId, n)?.exit_code !== undefined;

  if (visible) signalGroup(pgid, "SIGTERM", start);
  let killed = false;
  while (Date.now() - t0 < 2000) {
    if (exited()) return;
    if (!killed && Date.now() - t0 >= 1000) {
      killed = true;
      if (visible) signalGroup(pgid, "SIGKILL", start);
    }
    await sleep(25);
  }
  store.casAttempt(runId, n, { exit_code: undefined }, { exit_code: STOP_EXIT_CODE, ended_at: now() });
}
