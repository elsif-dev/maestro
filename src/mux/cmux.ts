import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import type { LivePane } from "../store/panes.ts";
import type { Store } from "../store/store.ts";
import { classify, TIMEOUT_EXIT } from "./cmux-errors.ts";
import { MuxUnavailable, type HostOpts, type Multiplexer } from "./mux.ts";

const execFileAsync = promisify(execFile);

/** The cmux pane ref stored on an attempt: a JSON object, never an opaque handle. */
export type CmuxRef = { workspace: string; screen: string; pane: string; surface: string };

/** Real cmux returns numeric JSON ids; a ref is well-formed whether its fields came through as strings or numbers. */
const isIdLike = (v: unknown): v is string | number => typeof v === "string" || typeof v === "number";

const isRef = (r: unknown): r is CmuxRef =>
  typeof r === "object" && r !== null &&
  isIdLike((r as CmuxRef).workspace) &&
  isIdLike((r as CmuxRef).screen) &&
  isIdLike((r as CmuxRef).pane) &&
  isIdLike((r as CmuxRef).surface);

/** A server error (exit 1), classified via `cmux-errors.classify`. */
class CmuxCallError extends Error {
  kind: "gone" | "key-exists" | "error";
  constructor(message: string, kind: "gone" | "key-exists" | "error") {
    super(message);
    this.kind = kind;
  }
}

const CALL_TIMEOUT_MS = 12_000;
const SCREEN = /^workers(-\d+)?$/;

/**
 * `CMUX_TUI_SOCKET` silently overrides `--session`, so it (and its sibling)
 * are always stripped; a controller launched from inside an agent session
 * also carries `CLAUDE_CODE_*`/`HERDR_*`, none of which belong in a cmux
 * call's env (Review Focus 1).
 */
function cleanEnv(env: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (k === "CMUX_TUI_SOCKET" || k === "CMUX_MUX_SOCKET") continue;
    if (k.startsWith("CLAUDE_CODE_") || k.startsWith("HERDR_")) continue;
    out[k] = v;
  }
  return out;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * cmux (0.1.0, protocol 9) hosts runners in panes of a durable `miestro`
 * workspace. See the spec's "Multiplexers" > "cmux" section for the exact
 * calls. The binary is resolved from `env.PATH`, never `process.env`.
 */
export function cmuxMux(o: {
  env: Record<string, string>;
  store: Store;
  bin?: string;
  session?: string;
  now?: () => number;
}): Multiplexer {
  const session = o.session ?? "miestro";
  const bin = o.bin ?? "cmux";
  const now = o.now ?? Date.now;
  const env = cleanEnv(o.env);
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  const socket = `${env.XDG_RUNTIME_DIR ?? "/tmp"}/cmux-tui-${uid}/${session}.sock`;

  async function call(args: string[]): Promise<any> {
    try {
      const { stdout } = await execFileAsync(bin, ["--socket", socket, "--json", ...args], {
        env, timeout: CALL_TIMEOUT_MS, encoding: "utf8",
      });
      return stdout.trim() ? JSON.parse(stdout) : {};
    } catch (e: any) {
      const stderr = typeof e.stderr === "string" ? e.stderr.trim() : "";
      const timedOut = Boolean(e.killed || e.signal);
      // A spawn failure (ENOENT, EACCES, …) has a string e.code, not a numeric exit: treat it as unavailable too.
      const exit = timedOut || typeof e.code !== "number" ? TIMEOUT_EXIT : e.code;
      const message = stderr || e.message || String(e);
      const kind = classify(exit, stderr);
      if (kind === "unavailable") throw new MuxUnavailable(timedOut ? `cmux ${args.join(" ")} timed out` : message);
      if (kind === "gone") throw new CmuxCallError(message, "gone");
      if (kind === "key-exists") throw new CmuxCallError(message, "key-exists");
      throw new CmuxCallError(message, "error");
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
    const child = spawn(bin, ["--headless", "--session", session], { env: serverEnv, detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
    const deadline = now() + CALL_TIMEOUT_MS;
    for (;;) {
      try {
        await call(["ping"]);
        return;
      } catch (e) {
        if (!(e instanceof MuxUnavailable) || now() >= deadline) throw e;
        await sleep(200);
      }
    }
  }

  async function ensureWorkspace(cwd: string): Promise<string> {
    const byKey = async (key: string) => {
      const listing = await call(["list-workspaces"]);
      return (listing.workspaces ?? []).find((w: any) => w.key === key);
    };
    let key: string | undefined;
    for (;;) {
      if (key === undefined) {
        key = o.store.tx(() => {
          const saved = o.store.muxState.get("cmux", "workspace_key");
          const next = saved ?? randomUUID();
          o.store.muxState.set("cmux", "workspace_key", next);
          return next;
        });
      }
      const live = await byKey(key);
      if (live) return String(live.id);
      try {
        const result = await call(["run", "--new-workspace", "--key", key, "--name", session, "--cwd", cwd, "--", "bash"]);
        return String(result.workspace);
      } catch (e) {
        if (e instanceof CmuxCallError && e.kind === "key-exists") {
          const workspace = await byKey(key);
          if (workspace) return String(workspace.id);
          continue;
        }
        if (e instanceof CmuxCallError && /tombstoned|unknown workspace/i.test(e.message)) {
          const failedKey = key;
          key = o.store.tx(() => {
            const saved = o.store.muxState.get("cmux", "workspace_key");
            const next = saved && saved !== failedKey ? saved : randomUUID();
            o.store.muxState.set("cmux", "workspace_key", next);
            return next;
          });
          continue;
        }
        throw e;
      }
    }
  }

  /** A pane carries no `surface` field: surfaces live in `tabs[active_tab].surface`, falling back to the first tab. */
  function activeTab(pane: any): { surface: string; dead: boolean } | undefined {
    const tabs = pane.tabs ?? [];
    const tab = tabs[pane.active_tab] ?? tabs[0];
    return tab === undefined ? undefined : { surface: String(tab.surface), dead: tab.dead === true };
  }

  async function findScreen(workspace: string, name: string): Promise<{ id: string; panes: Array<{ pane: string; surface: string }> } | undefined> {
    const listing = await call(["list-workspaces"]);
    const ws = (listing.workspaces ?? []).find((w: any) => String(w.id) === workspace);
    const screen = ws?.screens?.find((s: any) => s.name === name);
    if (!screen) return undefined;
    const panes = (screen.panes ?? []).flatMap((p: any) => {
      const tab = activeTab(p);
      return tab === undefined ? [] : [{ pane: String(p.id), surface: tab.surface }];
    });
    return { id: String(screen.id), panes };
  }

  /** Panes reusable by the registry: a dead active tab (a retained, finished command) is never reusable as a live pane. */
  async function listLive(workspace: string): Promise<LivePane[]> {
    const listing = await call(["list-workspaces"]);
    const ws = (listing.workspaces ?? []).find((w: any) => String(w.id) === workspace);
    if (!ws) return [];
    const out: LivePane[] = [];
    for (const screen of ws.screens ?? []) {
      if (!SCREEN.test(screen.name)) continue;
      for (const pane of screen.panes ?? []) {
        const tab = activeTab(pane);
        if (tab === undefined || tab.dead) continue;
        out.push({ ref: { workspace, screen: String(screen.id), pane: String(pane.id), surface: tab.surface }, screen: screen.name, createdAt: 0 });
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
      const surface = String(p.surface);
      try { await call(["rename-surface", "--surface", surface, "--name", h.label]); } catch { /* best-effort */ }
      return { ref: { workspace, screen: String(applied.screen), pane: String(p.pane), surface }, screen: screenName, createdAt: now() };
    }
    const newest = found.panes[found.panes.length - 1];
    if (!newest) throw new MuxUnavailable(`cmux screen ${screenName} has no pane to split`);
    const split = await call(["split", "--pane", newest.pane, "--dir", "right"]);
    const splitSurface = String(split.surface);
    const after = await findScreen(workspace, screenName);
    const newPane = after?.panes.find((p) => p.surface === splitSurface);
    if (!newPane) {
      try { await call(["close-surface", "--surface", splitSurface]); } catch { /* best-effort */ }
      throw new MuxUnavailable(`cmux split into ${screenName} produced no surface`);
    }
    const ran = await call(["run", "--pane", newPane.pane, "--cwd", h.cwd, "--name", h.label, "--", ...argv]);
    const surface = String(ran.surface);
    try { await call(["close-surface", "--surface", splitSurface]); } catch { /* best-effort */ }
    return { ref: { workspace, screen: found.id, pane: newPane.pane, surface }, screen: screenName, createdAt: now() };
  }

  /** Reuses a live, concluded-run pane: runs the new command in it directly, with a fresh surface. */
  async function reusePane(pane: LivePane, h: HostOpts): Promise<LivePane> {
    const ref = pane.ref as CmuxRef;
    const argv = ["env", "-i", ...Object.entries(h.env).map(([k, v]) => `${k}=${v}`), ...h.argv];
    const ran = await call(["run", "--pane", String(ref.pane), "--cwd", h.cwd, "--name", h.label, "--", ...argv]);
    const surface = String(ran.surface);
    return { ref: { workspace: String(ref.workspace), screen: String(ref.screen), pane: String(ref.pane), surface }, screen: pane.screen, createdAt: now() };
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
        (livePane) => reusePane(livePane, h),
      );
      return pane.ref as CmuxRef;
    },

    async alive(ref: unknown): Promise<boolean> {
      if (!isRef(ref)) throw new MuxUnavailable("malformed cmux pane ref");
      const surface = String(ref.surface);
      try {
        await call(["process-info", "--surface", surface]);
      } catch (e) {
        if (e instanceof CmuxCallError && e.kind === "gone") return false;
        throw e instanceof MuxUnavailable ? e : new MuxUnavailable(String(e));
      }
      // A finished command's tab can be retained (an attached client); process-info alone does not prove liveness.
      let listing: any;
      try {
        listing = await call(["list-workspaces"]);
      } catch (e) {
        throw e instanceof MuxUnavailable ? e : new MuxUnavailable(String(e));
      }
      for (const w of listing.workspaces ?? []) {
        for (const screen of w.screens ?? []) {
          for (const pane of screen.panes ?? []) {
            for (const tab of pane.tabs ?? []) {
              if (String(tab.surface) === surface) return tab.dead !== true;
            }
          }
        }
      }
      return false; // the surface is missing from every pane's tabs: gone
    },

    async close(ref: unknown): Promise<"closed" | "gone"> {
      if (!isRef(ref)) return "gone";
      try {
        await call(["close-surface", "--surface", String(ref.surface)]);
        return "closed";
      } catch (e) {
        if (e instanceof CmuxCallError && e.kind === "gone") return "gone";
        throw e instanceof MuxUnavailable ? e : new MuxUnavailable(String(e));
      }
    },

    async label(ref: unknown, text: string): Promise<void> {
      if (!isRef(ref)) return;
      try { await call(["rename-surface", "--surface", String(ref.surface), "--name", text]); } catch { /* swallowed */ }
    },
  };
}
