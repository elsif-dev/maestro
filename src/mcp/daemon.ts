import type { Ctx } from "../dispatch/launch.ts";

export type DaemonOptions = {
  env: Record<string, string>;
  stateDir: string;
  build: string;
  clock?: { now(): number; sleep(ms: number): Promise<void> };
  loadCtx?: (mainCheckout: string) => Ctx;
  drainMs?: number;
  /** Allows a test to hold one mutating tool operation open until released. */
  runMutation?: (name: string, args: Record<string, unknown>, ctx: Ctx) => Promise<unknown>;
};

export type Daemon = {
  handle(req: Request): Promise<Response>;
  listen(port: number, host?: string): Promise<{ port: number }>;
  drain(): Promise<void>;
  close(): Promise<void>;
};

export function createDaemon(_o: DaemonOptions): Daemon {
  throw new Error("not implemented");
}
