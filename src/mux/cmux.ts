import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import type { Store } from "../store/store.ts";
import type { LivePane } from "../store/panes.ts";
import { MuxUnavailable, type HostOpts, type Multiplexer } from "./mux.ts";

const execFileAsync = promisify(execFile);

/** The cmux pane ref stored on an attempt: a JSON object, never an opaque handle. */
export type CmuxRef = { workspace: string; screen: string; pane: string; surface: string };

const isRef = (r: unknown): r is CmuxRef =>
  typeof r === "object" && r !== null &&
  typeof (r as CmuxRef).workspace === "string" &&
  typeof (r as CmuxRef).screen === "string" &&
  typeof (r as CmuxRef).pane === "string" &&
  typeof (r as CmuxRef).surface === "string";

/** A server error (exit 1): a free-text message on stderr, e.g. "unknown surface 12". */
class CmuxCallError extends Error {}

const CALL_TIMEOUT_MS = 12_000;
const SCREEN = /^workers(-\d+)?$/;
const UNKNOWN_SURFACE = /^unknown surface \d+/;

/** `CMUX_TUI_SOCKET` silently overrides `--session`, so it (and its sibling) are always stripped. */
function cleanEnv(env: Record<string, string>): Record<string, string> {
  const out = { ...env };
  delete out.CMUX_TUI_SOCKET;
  delete out.CMUX_MUX_SOCKET;
  return out;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * cmux (0.1.0, protocol 9) hosts runners in panes of a durable `miestro`
 * workspace. See the spec's "Multiplexers" > "cmux" section for the exact
 * calls. The binary is resolved from `env.PATH`, never `process.env`.
 */
export function cmuxMux(o: { env: Record<string, string>; store: Store; session?: string }): Multiplexer {
  const session = o.session ?? "miestro";
  const env = cleanEnv(o.env);
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  const socket = `${env.XDG_RUNTIME_DIR ?? "/tmp"}/cmux-tui-${uid}/${session}.sock`;

  async function call(args: string[]): Promise<any> {
    try {
      const { stdout } = await execFileAsync("cmux", ["--socket", socket, "--json", ...args], {
        env, timeout: CALL_TIMEOUT_MS, encoding: "utf8",
      });
      return stdout.trim() ? JSON.parse(stdout) : {};
    } catch (e: any) {
      const message = (typeof e.stderr === "string" && e.stderr.trim()) || e.message || String(e);
      if (e.killed || e.signal) throw new MuxUnavailable(`cmux ${args.join(" ")} timed out`);
      if (e.code === 1) throw new CmuxCallError(message);
      // code 3 (unreachable), 2 (usage, should not happen) or a spawn failure (ENOENT, …): all unreachable.
      throw new MuxUnavailable(message);
    }
  }

  async function ensureServer(): Promise<void> {
    try {
      await call(["ping"]);
      return;
    } catch (e) {
      if (!(e instanceof MuxUnavailable)) throw e;
      // The binary itself is missing (not just the session down): nothing to start.
      if (/ENOENT/.test(e.message)) throw e;
    }
    const serverEnv: Record<string, string> = {};
    for (const k of ["HOME", "PATH", "TERM", "XDG_RUNTIME_DIR"]) if (env[k] !== undefined) serverEnv[k] = env[k];
    const child = spawn("cmux", ["--headless", "--session", session], { env: serverEnv, detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
    const deadline = Date.now() + CALL_TIMEOUT_MS;
    for (;;) {
      try {
        await call(["ping"]);
        return;
      } catch (e) {
        if (!(e instanceof MuxUnavailable) || Date.now() >= deadline) throw e;
        await sleep(200);
      }
    }
  }

  async function ensureWorkspace(cwd: string): Promise<string> {
    const existingId = o.store.muxState.get("cmux", "workspace_id");
    if (existingId !== undefined) {
      const listing = await call(["list-workspaces"]);
      if ((listing.workspaces ?? []).some((w: any) => w.id === existingId)) return existingId;
    }
    let key = o.store.muxState.get("cmux", "workspace_key");
    for (;;) {
      if (key === undefined) {
        key = randomUUID();
        o.store.muxState.set("cmux", "workspace_key", key);
      }
      try {
        const result = await call(["run", "--new-workspace", "--key", key, "--name", session, "--cwd", cwd, "--", "bash"]);
        o.store.muxState.set("cmux", "workspace_id", result.workspace);
        return result.workspace;
      } catch (e) {
        if (e instanceof CmuxCallError && /tombstoned|unknown workspace/i.test(e.message)) {
          key = undefined;
          continue;
        }
        throw e;
      }
    }
  }

  async function findScreen(workspace: string, name: string): Promise<{ id: string; panes: Array<{ pane: string; surface: string }> } | undefined> {
    const listing = await call(["list-workspaces"]);
    const ws = (listing.workspaces ?? []).find((w: any) => w.id === workspace);
    const screen = ws?.screens?.find((s: any) => s.name === name);
    if (!screen) return undefined;
    return { id: screen.id, panes: (screen.panes ?? []).map((p: any) => ({ pane: p.id, surface: p.surface })) };
  }

  async function listLive(workspace: string): Promise<LivePane[]> {
    const listing = await call(["list-workspaces"]);
    const ws = (listing.workspaces ?? []).find((w: any) => w.id === workspace);
    if (!ws) return [];
    const out: LivePane[] = [];
    for (const screen of ws.screens ?? []) {
      if (!SCREEN.test(screen.name)) continue;
      for (const pane of screen.panes ?? []) {
        out.push({ ref: { workspace, screen: screen.id, pane: pane.id, surface: pane.surface }, screen: screen.name, createdAt: 0 });
      }
    }
    return out;
  }

  async function createPane(workspace: string, screenName: string, h: HostOpts): Promise<LivePane> {
    const argv = ["env", "-i", ...Object.entries(h.env).map(([k, v]) => `${k}=${v}`), ...h.argv];
    const found = await findScreen(workspace, screenName);
    if (!found) {
      const layout = JSON.stringify({ type: "leaf", cwd: h.cwd, command: argv });
      const applied = await call(["apply-layout", "--workspace", workspace, "--name", screenName, "--layout", layout]);
      const p = applied.panes[0];
      try { await call(["rename-surface", "--surface", p.surface, "--name", h.label]); } catch { /* best-effort */ }
      return { ref: { workspace, screen: applied.screen, pane: p.pane, surface: p.surface }, screen: screenName, createdAt: Date.now() };
    }
    const newest = found.panes[found.panes.length - 1]!;
    const split = await call(["split", "--pane", newest.pane, "--dir", "right"]);
    const after = await findScreen(workspace, screenName);
    const newPane = after!.panes.find((p) => p.surface === split.surface)!;
    const ran = await call(["run", "--pane", newPane.pane, "--cwd", h.cwd, "--name", h.label, "--", ...argv]);
    try { await call(["close-surface", "--surface", split.surface]); } catch { /* best-effort */ }
    return { ref: { workspace, screen: found.id, pane: newPane.pane, surface: ran.surface }, screen: screenName, createdAt: Date.now() };
  }

  return {
    name: "cmux",

    async host(h: HostOpts): Promise<CmuxRef> {
      await ensureServer();
      const workspace = await ensureWorkspace(h.cwd);
      const pane = await o.store.panes.claim(
        "cmux", h.runId, h.n,
        () => listLive(workspace),
        (screenName) => createPane(workspace, screenName, h),
      );
      return pane.ref as CmuxRef;
    },

    async alive(ref: unknown): Promise<boolean> {
      if (!isRef(ref)) return false;
      try {
        await call(["process-info", "--surface", ref.surface]);
        return true;
      } catch (e) {
        if (e instanceof CmuxCallError && UNKNOWN_SURFACE.test(e.message)) return false;
        throw e instanceof MuxUnavailable ? e : new MuxUnavailable(String(e));
      }
    },

    async close(ref: unknown): Promise<"closed" | "gone"> {
      if (!isRef(ref)) return "gone";
      try {
        await call(["close-surface", "--surface", ref.surface]);
        return "closed";
      } catch (e) {
        if (e instanceof CmuxCallError && UNKNOWN_SURFACE.test(e.message)) return "gone";
        throw e instanceof MuxUnavailable ? e : new MuxUnavailable(String(e));
      }
    },

    async label(ref: unknown, text: string): Promise<void> {
      if (!isRef(ref)) return;
      try { await call(["rename-surface", "--surface", ref.surface, "--name", text]); } catch { /* swallowed */ }
    },
  };
}
