export type Clock = { now(): number; sleep(ms: number): Promise<void> };
export type Health = { build: string; pid: number; root?: string };

export type EnsureMcpDaemonOptions = {
  env: Record<string, string>;
  stateDir: string;
  port: number;
  build: string;
  clock: Clock;
  restart?: boolean;
  startupWaitMs?: number;
  pollMs?: number;
  /** Starts the detached daemon with its exact argv and log path; returns its pid. */
  spawn: (argv: string[], logPath: string) => { pid: number };
  /** Checks whether a recorded or newly spawned pid still exists. */
  isAlive: (pid: number) => boolean;
  /** Signals an old daemon; SIGTERM must precede any replacement spawn. */
  kill: (pid: number, sig: NodeJS.Signals) => void;
  /** Probes /__maestro and returns null unless a Maestro identity answered. */
  fetchHealth: (url: string) => Promise<Health | null>;
};

export type EnsureResult = { url: string; port: number; pid: number; started: boolean; replaced: boolean };

export async function ensureMcpDaemon(_options: EnsureMcpDaemonOptions): Promise<EnsureResult> {
  throw new Error("not implemented");
}
