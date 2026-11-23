import { join } from "node:path";
import { findCheckouts, findMainCheckout } from "../config/checkout.ts";
import { newRunId } from "../dispatch/ids.ts";
import { mintToken, refreshTokenIdentity } from "../inbox/tokens.ts";
import { bootId, procStart } from "../runner/procs.ts";
import { claudeSessionIdFor } from "../session/claude-session.ts";
import { openStore } from "../store/sqlite.ts";
import type { Store } from "../store/store.ts";

export type Clock = { now(): number; sleep(ms: number): Promise<void> };
export type EnsureInput = { env: Record<string, string>; stateDir: string; port: number; build: string; clock: Clock };
export type EnsureResult = { url: string; port: number; pid: number; started: boolean };
export type McpHeadersOptions = {
  env: Record<string, string | undefined>;
  cwd: string;
  projectDir?: string;
  configDir: string;
  parentPid: number;
  clock: Clock;
  stateDir: string;
  port: number;
  build: string;
  ensure: (input: EnsureInput) => Promise<EnsureResult>;
  healthy: (url: string) => Promise<boolean>;
  /** Never called: the helper never holds a handle that can kill the daemon it finds or starts. */
  kill?: () => void;
};

/** The spawner (`ensureMcpDaemon`) owns the full startup deadline; the helper only polls within its own shorter budget. */
const HELPER_POLL_BUDGET_MS = 8_000;
const HELPER_POLL_INTERVAL_MS = 250;

export function projectDirFromArgs(args: string[]): string | undefined {
  const index = args.indexOf("--project");
  // Claude may split an expanded path on spaces; all following words belong to the path.
  return index < 0 ? undefined : args.slice(index + 1).join(" ") || undefined;
}

async function waitHealthy(url: string, clock: Clock, healthy: (url: string) => Promise<boolean>): Promise<void> {
  const deadline = clock.now() + HELPER_POLL_BUDGET_MS;
  while (clock.now() < deadline) {
    if (await healthy(url)) return;
    await clock.sleep(Math.min(HELPER_POLL_INTERVAL_MS, deadline - clock.now()));
  }
  if (await healthy(url)) return;
  throw new Error("maestro mcp daemon did not answer healthy within the helper's poll budget");
}

function refreshIdentity(store: Store, rawToken: string, configDir: string, parentPid: number, env: Record<string, string | undefined>): void {
  const sessionId = claudeSessionIdFor(configDir, parentPid, env);
  if (sessionId) refreshTokenIdentity(store, rawToken, { sessionId });
  // The session id keys lease ownership; the holder is the live Claude process the lease broker checks (#307).
  const start = procStart(parentPid);
  const boot = bootId();
  if (start !== null && boot !== null) refreshTokenIdentity(store, rawToken, { holder: { pid: parentPid, start, bootId: boot } });
}

/** Mints or echoes `MAESTRO_MCP_*` headers for one MCP connection, running before every connection attempt. */
export async function runMcpHeaders(o: McpHeadersOptions): Promise<{ headers: Record<string, string> }> {
  const ensured = await o.ensure({ env: o.env as Record<string, string>, stateDir: o.stateDir, port: o.port, build: o.build, clock: o.clock });
  await waitHealthy(`http://127.0.0.1:${ensured.port}/__maestro`, o.clock, o.healthy);

  const envToken = o.env.MAESTRO_MCP_CALLER;
  const envCheckout = o.env.MAESTRO_MCP_CHECKOUT;
  if (envToken && envCheckout) {
    const mainCheckout = findMainCheckout(envCheckout);
    const store = openStore(join(mainCheckout, ".maestro", "maestro.db"));
    try {
      refreshIdentity(store, envToken, o.configDir, o.parentPid, o.env);
    } finally {
      store.close();
    }
    return { headers: { Authorization: `Bearer ${envToken}`, "X-Maestro-Checkout": envCheckout } };
  }

  const dir = o.projectDir || o.env.CLAUDE_PROJECT_DIR || o.cwd;
  const { main, toplevel } = findCheckouts(dir);
  const scope = toplevel === main ? "project" : "worktree";
  const store = openStore(join(main, ".maestro", "maestro.db"));
  try {
    const rawToken = mintToken(store, newRunId("controller", o.clock.now()), o.clock.now(), [], { checkout: toplevel, kind: "controller", scope });
    refreshIdentity(store, rawToken, o.configDir, o.parentPid, o.env);
    return { headers: { Authorization: `Bearer ${rawToken}`, "X-Maestro-Checkout": toplevel } };
  } finally {
    store.close();
  }
}

/** The three env vars a launcher puts into a controller's env: shared by `startWork` and `session_restart`. */
export function mintControllerEnv(
  ctx: { store: Store; now: () => number; env: Record<string, string> },
  checkout: string,
  scope: "project" | "worktree",
): { MAESTRO_MCP_URL: string; MAESTRO_MCP_CALLER: string; MAESTRO_MCP_CHECKOUT: string } {
  const url = ctx.env.MAESTRO_MCP_URL ?? "http://127.0.0.1:47990/mcp";
  const token = mintToken(ctx.store, newRunId("controller", ctx.now()), ctx.now(), [], { checkout, kind: "controller", scope });
  return { MAESTRO_MCP_URL: url, MAESTRO_MCP_CALLER: token, MAESTRO_MCP_CHECKOUT: checkout };
}
