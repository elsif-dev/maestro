import type { Ctx } from "../dispatch/launch.ts";
import { runLeaseHook } from "../lease/hook.ts";
import { configuredCommands } from "../lease/match.ts";
import { runInboxPending } from "../inbox/nudge-cli.ts";

export type HookRouteOptions = {
  payload: Record<string, unknown>;
  cwd: string;
  ctx: Ctx;
  env: Record<string, string>;
  now: () => number;
  runId?: string;
  /** Processes whose granted leases cover the caller; defaults to the hook process's own ancestors. */
  ancestors?: Array<{ pid: number; start: string }>;
  /** True when a live grant holder is the process that sent this hook request (#383). */
  callerHolds?: (pid: number) => boolean;
  paths: { main: string; toplevel: string };
};

export async function handleHookRequest(request: Request, options: HookRouteOptions): Promise<Response> {
  const path = new URL(request.url);
  let output = "";
  if (path.pathname === "/hooks/lease") {
    output = runLeaseHook({
      payload: options.payload, cwd: options.cwd, env: options.env,
      strategy: options.ctx.cfg.workflow.lease_hook,
      configured: configuredCommands(options.ctx.cfg), now: options.now,
      checkout: options.paths.toplevel,
      loadConfig: () => options.ctx.cfg,
      ...(options.ancestors ? { ancestors: options.ancestors } : {}),
      ...(options.callerHolds ? { callerHolds: options.callerHolds } : {}),
    }).stdout;
  } else if (path.pathname === "/hooks/inbox-pending") {
    const event = path.searchParams.get("event");
    if (event !== "PostToolUse" && event !== "UserPromptSubmit") {
      return Response.json({ error: "invalid hook event" }, { status: 400 });
    }
    const chunks: string[] = [];
    await runInboxPending(["--event", event, ...(options.runId ? ["--run", options.runId] : ["--controller"])], {
      cwd: options.cwd, env: options.env, now: options.now,
      paths: options.paths,
      stdin: (async function* () { yield JSON.stringify(options.payload); })(),
      stdout: { write: value => { chunks.push(value); } },
    });
    output = chunks.join("");
  }
  return new Response(output, { status: 200,
    ...(output ? { headers: { "content-type": "application/json" } } : {}) });
}
