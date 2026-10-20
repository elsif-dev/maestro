import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import type { LivePane } from "../store/panes.ts";
import type { Store } from "../store/store.ts";
import { classify, TIMEOUT_EXIT } from "./cmux-errors.ts";
import { MuxUnavailable, type AgentEvent, type AgentState, type HostOpts, type Multiplexer, type Notice } from "./mux.ts";

const execFileAsync = promisify(execFile);
export type CmuxRef = { workspace: string; screen: string; pane: string; surface: string; tab?: string };
const isRef = (r: unknown): r is CmuxRef => typeof r === "object" && r !== null &&
  ["workspace", "screen", "pane", "surface"].every((k) => typeof (r as Record<string, unknown>)[k] === "string" && Boolean((r as Record<string, unknown>)[k]));
class CmuxCallError extends Error { kind: "gone" | "error"; constructor(message: string, kind: "gone" | "error") { super(message); this.kind = kind; } }
const CALL_TIMEOUT_MS = 12_000;
const SCREEN = /^workers(-\d+)?$/;

/** Blanks out `env -i K=V ...` values in a cmux error message, which otherwise leaks passthrough secrets (and the worker token, if ever re-added). */
function redactEnvArgs(text: string): string {
  const marker = "env -i ";
  const idx = text.indexOf(marker);
  if (idx < 0) return text;
  const before = text.slice(0, idx + marker.length);
  const tokens = text.slice(idx + marker.length).split(" ");
  let i = 0;
  const redacted: string[] = [];
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]!)) {
    redacted.push(tokens[i]!.replace(/=.*/, "=***"));
    i++;
  }
  return before + [...redacted, ...tokens.slice(i)].join(" ");
}

function cleanEnv(env: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (k === "CMUX_TUI_SOCKET" || k === "CMUX_MUX_SOCKET" || k.startsWith("CLAUDE_CODE_") || k.startsWith("HERDR_")) continue;
    out[k] = v;
  }
  return out;
}

export function cmuxMux(o: { env: Record<string, string>; store: Store; bin?: string; session?: string; now?: () => number }): Multiplexer {
  const session = o.session ?? "miestro", bin = o.bin ?? "cmux", now = o.now ?? Date.now, env = cleanEnv(o.env);
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  const socket = `${env.XDG_RUNTIME_DIR ?? "/tmp"}/cmux-tui-${uid}/${session}.sock`;

  async function call(args: string[], callEnv = env, routed = true): Promise<any> {
    try {
      const { stdout } = await execFileAsync(bin, routed ? ["--socket", socket, "--json", ...args] : args, { env: callEnv, timeout: CALL_TIMEOUT_MS, encoding: "utf8" });
      return routed && stdout.trim() ? JSON.parse(stdout) : {};
    } catch (e: any) {
      const stderr = typeof e.stderr === "string" ? e.stderr.trim() : "";
      const timedOut = Boolean(e.killed || e.signal);
      const exit = timedOut || typeof e.code !== "number" ? TIMEOUT_EXIT : e.code;
      const kind = classify(exit, stderr);
      const message = redactEnvArgs(timedOut ? `cmux ${args.join(" ")} timed out` : stderr || e.message || String(e));
      if (kind === "unavailable") throw new MuxUnavailable(message);
      throw new CmuxCallError(message, kind === "gone" ? "gone" : "error");
    }
  }
  async function ensureServer(): Promise<void> {
    const minimal: Record<string, string> = {};
    for (const k of ["HOME", "PATH", "TERM", "XDG_RUNTIME_DIR"]) if (env[k] !== undefined) minimal[k] = env[k];
    await call(["server", "ensure", "--session", session], minimal, false);
  }
  async function ensureWorkspace(): Promise<string> {
    for (;;) {
      const key = o.store.tx(() => {
        const saved = o.store.muxState.get("cmux", "workspace_key") ?? randomUUID();
        o.store.muxState.set("cmux", "workspace_key", saved); return saved;
      });
      const created = await call(["workspace", "create", "--empty", "--name", session, "--correlation-key", key]);
      const id = String(created.value.workspace_id);
      if (!created.replayed || (await call(["workspace", "list"])).some((w: any) => w.id === id)) return id;
      o.store.tx(() => {
        if (o.store.muxState.get("cmux", "workspace_key") === key) o.store.muxState.set("cmux", "workspace_key", randomUUID());
      });
    }
  }
  function leaves(node: unknown): Array<{ pane_id: string; active_tab_id: string | null }> {
    if (!node || typeof node !== "object") return [];
    if (Array.isArray(node)) return node.flatMap(leaves);
    const x = node as Record<string, unknown>;
    if (x.kind === "leaf" && typeof x.pane_id === "string") return [{ pane_id: x.pane_id, active_tab_id: typeof x.active_tab_id === "string" ? x.active_tab_id : null }];
    return Object.values(x).flatMap(leaves);
  }
  async function screens(workspace: string): Promise<any[]> { return call(["workspace", workspace, "screen", "list"]); }
  async function listLive(workspace: string): Promise<LivePane[]> {
    const [all, tabs] = await Promise.all([screens(workspace), call(["tab", "list"])]);
    const byTab = new Map(tabs.map((t: any) => [t.id, t]));
    const out: LivePane[] = [];
    for (const sc of all) {
      if (!SCREEN.test(sc.name)) continue;
      for (const leaf of leaves(sc.layout?.root)) {
        const tab: any = byTab.get(leaf.active_tab_id);
        if (!tab || tab.pane_id !== leaf.pane_id || tab.content_kind !== "terminal") continue;
        try {
          const term = await call(["terminal", tab.content_id, "show"]);
          if (term.running !== true && term.lifecycle !== "running") continue;
        } catch (e) { if (e instanceof CmuxCallError && e.kind === "gone") continue; throw e; }
        out.push({ ref: { workspace, screen: sc.id, pane: leaf.pane_id, surface: tab.content_id, tab: tab.id }, screen: sc.name, createdAt: 0 });
      }
    }
    return out;
  }
  const argv = (h: HostOpts) => ["env", "-i", ...Object.entries(h.env).map(([k, v]) => `${k}=${v}`), ...h.argv];
  const run = async (pane: string, h: HostOpts) => (await call(["pane", pane, "run", "--cwd", h.cwd, "--name", h.label, "--", ...argv(h)])).value;
  const ref = (v: any): CmuxRef => ({ workspace: v.workspace_id, screen: v.screen_id, pane: v.pane_id, surface: v.terminal_id, tab: v.tab_id });
  async function createPane(workspace: string, name: string, h: HostOpts): Promise<LivePane> {
    let found = (await screens(workspace)).find((s: any) => s.name === name);
    if (!found) {
      const stateKey = `screen_key:${workspace}:${name}`;
      for (;;) {
        const key = o.store.tx(() => {
          const saved = o.store.muxState.get("cmux", stateKey) ?? randomUUID();
          o.store.muxState.set("cmux", stateKey, saved); return saved;
        });
        const created = await call(["workspace", workspace, "screen", "create", "--name", name, "--correlation-key", key]);
        if (!created.replayed) {
          const worker = await run(created.value.pane_id, h);
          try { await call(["terminal", created.value.terminal_id, "close"]); } catch { /* shell may have exited */ }
          return { ref: ref(worker), screen: name, createdAt: now() };
        }
        found = (await screens(workspace)).find((s: any) => s.id === created.value.screen_id);
        if (found) break;
        o.store.tx(() => {
          if (o.store.muxState.get("cmux", stateKey) === key) o.store.muxState.set("cmux", stateKey, randomUUID());
        });
      }
    }
    const panes = leaves(found.layout?.root);
    const newest = panes.at(-1);
    if (!newest) throw new MuxUnavailable(`cmux screen ${name} has no pane to split`);
    const split = (await call(["pane", newest.pane_id, "split", "--right", "--cwd", h.cwd])).value;
    try {
      const after = (await screens(workspace)).find((s: any) => s.id === found.id);
      if (!leaves(after?.layout?.root).some((p) => p.pane_id === split.pane_id)) throw new MuxUnavailable(`cmux split into ${name} produced no pane`);
      const worker = await run(split.pane_id, h);
      return { ref: ref(worker), screen: name, createdAt: now() };
    } finally { try { await call(["terminal", split.terminal_id, "close"]); } catch { /* best effort */ } }
  }
  async function reusePane(pane: LivePane, h: HostOpts): Promise<LivePane> {
    const old = pane.ref as CmuxRef;
    return { ref: ref(await run(old.pane, h)), screen: pane.screen, createdAt: now() };
  }
  return { name: "cmux",
    capabilities: new Set(["agent", "notify"]),
    async host(h) {
      await ensureServer(); const workspace = await ensureWorkspace();
      const pane = await o.store.panes.claim("cmux", h.runId, h.n, () => listLive(workspace), (name) => createPane(workspace, name, h), (live) => reusePane(live, h));
      return pane.ref as CmuxRef;
    },
    async alive(value) {
      if (!isRef(value)) throw new MuxUnavailable("malformed cmux pane ref");
      try { const term = await call(["terminal", value.surface, "show"]); return term.running === true || term.lifecycle === "running"; }
      catch (e) { if (e instanceof CmuxCallError && e.kind === "gone") return false; throw e instanceof MuxUnavailable ? e : new MuxUnavailable(String(e)); }
    },
    async close(value) {
      if (!isRef(value)) return "gone";
      try { await call(["terminal", value.surface, "close"]); return "closed"; }
      catch (e) { if (e instanceof CmuxCallError && e.kind === "gone") return "gone"; throw e instanceof MuxUnavailable ? e : new MuxUnavailable(String(e)); }
    },
    async label(value, text) {
      if (!isRef(value)) return;
      try { const tab = value.tab ?? (await call(["terminal", value.surface, "show"])).tab_id; await call(["tab", tab, "rename", "--name", text]); } catch { /* labelling is best effort */ }
    },
    async reportAgent(value, state: AgentState) {
      if (!isRef(value)) return;
      try { await call(["agent", "report", "--terminal", value.surface, "--state", state, "--source", "socket"]); } catch { /* registration is best effort */ }
    },
    async agentEvent(value, e: AgentEvent) {
      if (!isRef(value)) return;
      try { await call(["agent", "hook", "emit", "--source", e.source, "--event", e.event, "--terminal", value.surface]); } catch { /* event is best effort */ }
    },
    async notify(_value, n: Notice) {
      try { await call(["notification", "create", "--title", n.title, "--body", n.body, "--level", n.level]); } catch { /* notification is best effort */ }
    },
  };
}
