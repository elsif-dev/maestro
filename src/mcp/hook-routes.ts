import type { Ctx } from "../dispatch/launch.ts";

/** Daemon calls this after selecting the request's checkout and validating any supplied bearer. */
export type HookRouteOptions = {
  env: Record<string, string>;
  clock: { now(): number };
  loadCtx: (mainCheckout: string) => Ctx;
};

export function handleHookRequest(_request: Request, _options: HookRouteOptions): Promise<Response> {
  throw new Error("not implemented");
}
