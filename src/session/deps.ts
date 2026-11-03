import type { Ctx } from "../dispatch/launch.ts";

export type SessionDeps = {
  mux: any;
  tracker?: any;
  prClient?: any;
  queueDriver: { status(): any; resume(): Promise<any>; stop(): Promise<any> };
  git: (...args: any[]) => string;
  clock: { now(): number; sleep(ms: number): Promise<void> };
};

export function buildDeps(_ctx: Ctx): SessionDeps { throw new Error("not implemented"); }
