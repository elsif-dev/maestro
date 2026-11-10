import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import type { Store } from "../store/store.ts";

type Probe = { platform?: NodeJS.Platform; run?: (file: string, args: string[], options: { encoding: "utf8"; timeout: number; stdio: "pipe"; env: NodeJS.ProcessEnv }) => string };
const command = (file: string, args: string[], options: { encoding: "utf8"; timeout: number; stdio: "pipe"; env: NodeJS.ProcessEnv }): string => execFileSync(file, args, options);

export function parseDarwinMounts(output: string): string | null {
  const rows: string[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = /^(.*?) on (.*) \(([^,)]+)[^)]*\)$/.exec(line);
    if (!match) continue;
    const [, device, mountpoint, type] = match;
    const flags = line.slice(line.lastIndexOf("(") + 1, -1).split(/,\s*/);
    const options = flags.includes("read-only") ? "ro" : "rw";
    rows.push(`${device!.replace(/ /g, "\\040")} ${mountpoint!.replace(/ /g, "\\040")} ${type} ${options} 0 0`);
  }
  return rows.length ? rows.join("\n") : null;
}

export function parseDarwinBoottime(output: string): string | null {
  const match = /\{\s*sec\s*=\s*(\d+)\s*,\s*usec\s*=\s*(\d+)\s*\}/.exec(output);
  return match ? `darwin-${match[1]}.${match[2]}` : null;
}

export function parseDarwinLstart(output: string): string | null {
  const time = Date.parse(`${output.trim()} UTC`);
  return Number.isFinite(time) && time > 0 ? String(time / 1000) : null;
}

function runProbe(probe: Probe, file: string, args: string[]): string {
  return (probe.run ?? command)(file, args, { encoding: "utf8", timeout: 1_000, stdio: "pipe", env: { ...process.env, LC_ALL: "C", TZ: "UTC" } });
}

export function readMounts(probe: Probe = {}): string | null {
  const platform = probe.platform ?? process.platform;
  if (platform === "darwin") { try { return parseDarwinMounts(runProbe(probe, "/sbin/mount", [])); } catch { return null; } }
  try { return readFileSync("/proc/mounts", "utf8"); } catch { return null; }
}

/** Linux: field 22 (starttime) of /proc/<pid>/stat; macOS: `ps` lstart as epoch seconds. Null when the process is gone. */
export function procStart(pid: number, probe: Probe = {}): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if ((probe.platform ?? process.platform) === "darwin") {
    try { return parseDarwinLstart(runProbe(probe, "/bin/ps", ["-o", "lstart=", "-p", String(pid)])); } catch { return null; }
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // comm (field 2) may contain spaces and parens; fields resume after the last ')'.
    const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return rest[19] ?? null; // field 3 is rest[0], so field 22 is rest[19]
  } catch {
    return null;
  }
}

/** Boot identity (Linux boot_id, macOS kern.boottime), or null when the system does not expose it. */
export function bootId(probe: Probe = {}): string | null {
  if ((probe.platform ?? process.platform) === "darwin") {
    try { return parseDarwinBoottime(runProbe(probe, "/usr/sbin/sysctl", ["-n", "kern.boottime"])); } catch { return null; }
  }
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
