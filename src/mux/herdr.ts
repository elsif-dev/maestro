import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LivePane } from "../store/panes.ts";
import type { Store } from "../store/store.ts";
import { classify, TIMEOUT_EXIT } from "./herdr-errors.ts";
import { MuxUnavailable, type Multiplexer } from "./mux.ts";

export type HerdrRef = { session: string | null; workspace: string; tab: string; pane: string; terminal: string };
export type HerdrWorkspaceRef = { session: string | null; workspace: string; root?: string; created?: boolean };

const TIMEOUT_MS = 12_000;
const WORKER_TAB = /^workers(-\d+)?$/;

export const HERDR_EVENT_STATE: Record<string, "idle" | "working" | "blocked" | "release"> = {
  SessionStart: "idle", Stop: "idle", "session.created": "idle", "session.idle": "idle",
  UserPromptSubmit: "working", user_prompt_submit: "working", PreToolUse: "working", Notification: "working",
  PermissionRequest: "blocked", "permission.asked": "blocked", "question.asked": "blocked", "session.error": "blocked",
  SessionEnd: "release", "session.deleted": "release", "session.end": "release",
};

class HerdrCallError extends Error {
  kind: "gone" | "error";
  constructor(message: string, kind: "gone" | "error") { super(message); this.kind = kind; }
}

function isRef(value: unknown): value is HerdrRef {
  if (typeof value !== "object" || value === null) return false;
  const r = value as Record<string, unknown>;
  return (r.session === null || typeof r.session === "string") &&
    ["workspace", "tab", "pane", "terminal"].every(k => typeof r[k] === "string" && Boolean(r[k]));
}

function isWorkspaceRef(value: unknown): value is HerdrWorkspaceRef {
  if (typeof value !== "object" || value === null) return false;
  const r = value as Record<string, unknown>;
  return (r.session === null || typeof r.session === "string") && typeof r.workspace === "string" && r.workspace.length > 0 &&
    (r.root === undefined || (typeof r.root === "string" && r.root.length > 0)) &&
    (r.created === undefined || typeof r.created === "boolean");
}

export function shQuote(s: string): string { return `'${s.replaceAll("'", "'\\''")}'`; }

export function herdrMux(o: { env: Record<string, string>; store: Store; runsDir: string; bin?: string; now?: () => number }): Multiplexer {
  const bin = o.bin ?? "herdr";
  const now = o.now ?? Date.now;
  const env = Object.fromEntries(Object.entries(o.env).filter(([key]) => !key.startsWith("HERDR_")));

  async function call(session: string | null, args: string[]): Promise<any> {
    const argv = session === null ? args : ["--session", session, ...args];
    let stdout: string;
    try {
      stdout = await new Promise<string>((resolve, reject) => {
        const child = execFile(bin, argv, { env, encoding: "utf8", timeout: TIMEOUT_MS, killSignal: "SIGKILL" },
          (error, output, stderr) => {
            if (error) { Object.assign(error, { stdout: output, stderr }); reject(error); }
            else resolve(output);
          });
        child.stdin?.end();
      });
    } catch (error) {
      const e = error as NodeJS.ErrnoException & { stderr?: string; stdout?: string; killed?: boolean; signal?: string };
      const exit = e.killed || e.signal || typeof e.code !== "number" ? TIMEOUT_EXIT : e.code;
      const kind = classify(exit, e.stderr ?? "", e.stdout ?? "");
      const message = e.killed || e.signal ? `herdr ${args.slice(0, 2).join(" ")} timed out` : e.stderr?.trim() || e.message || "herdr call failed";
      if (kind === "unavailable") throw new MuxUnavailable(message);
      throw new HerdrCallError(message, kind === "gone" ? "gone" : "error");
    }
    if (!stdout.trim()) return {};
    try { return JSON.parse(stdout); }
    catch { throw new HerdrCallError("malformed herdr response", "error"); }
  }

  async function workspace(session: string | null, preferred: string | undefined, cwd: string): Promise<string> {
    const listed = (await call(session, ["workspace", "list"])).result.workspaces as Array<{ workspace_id: string; label: string }>;
    if (preferred && listed.some(w => w.workspace_id === preferred)) return preferred;
    const fallback = listed.find(w => w.label === "maestro");
    if (fallback) return fallback.workspace_id;
    const created = await call(session, ["workspace", "create", "--label", "maestro", "--cwd", cwd, "--no-focus"]);
    return created.result.workspace.workspace_id as string;
  }

  async function panes(session: string | null, workspaceId?: string): Promise<any[]> {
    const result = await call(session, workspaceId ? ["pane", "list", "--workspace", workspaceId] : ["pane", "list"]);
    return result.result.panes;
  }

  async function resolvePane(ref: HerdrRef): Promise<string | null> {
    try {
      const found = (await panes(ref.session, ref.workspace)).find(p => p.terminal_id === ref.terminal);
      if (found) return found.pane_id;
    } catch (error) { if (!(error instanceof HerdrCallError && error.kind === "gone")) throw error; }
    return (await panes(ref.session)).find(p => p.terminal_id === ref.terminal)?.pane_id ?? null;
  }

  async function listLive(session: string | null, workspaceId: string): Promise<LivePane[]> {
    const [tabsResult, allPanes] = await Promise.all([
      call(session, ["tab", "list", "--workspace", workspaceId]), panes(session, workspaceId),
    ]);
    const tabs = new Map<string, string>();
    for (const tab of tabsResult.result.tabs as Array<{ tab_id: string; label: string }>) {
      if (WORKER_TAB.test(tab.label)) tabs.set(tab.tab_id, tab.label);
    }
    return allPanes.flatMap(p => {
      const screen = tabs.get(p.tab_id);
      return screen ? [{ ref: { session, workspace: p.workspace_id, tab: p.tab_id, pane: p.pane_id, terminal: p.terminal_id } satisfies HerdrRef, screen, createdAt: 0 }] : [];
    });
  }

  async function create(session: string | null, workspaceId: string, screen: string, h: Parameters<Multiplexer["host"]>[0]): Promise<LivePane> {
    const tabs = (await call(session, ["tab", "list", "--workspace", workspaceId])).result.tabs as Array<{ tab_id: string; label: string; number: number }>;
    const found = tabs.filter(t => t.label === screen).sort((a, b) => a.number - b.number)[0];
    const newTab = async (): Promise<any> => (await call(session, ["tab", "create", "--workspace", workspaceId, "--label", screen, "--cwd", h.cwd, "--no-focus"])).result.root_pane;
    const split = async (paneId: string): Promise<any> => (await call(session, ["pane", "split", paneId, "--direction", "right", "--cwd", h.cwd, "--no-focus"])).result.pane;
    let pane: any;
    if (found) {
      const inTab = (await panes(session, workspaceId)).filter(p => p.tab_id === found.tab_id);
      const newest = inTab.at(-1);
      if (newest) {
        try { pane = await split(newest.pane_id); }
        catch (error) {
          if (!(error instanceof HerdrCallError && error.kind === "gone")) throw error;
          const live = (await listLive(session, workspaceId)).filter(p => p.screen === screen && (p.ref as HerdrRef).pane !== newest.pane_id);
          const alternate = live.at(-1);
          if (alternate) {
            try { pane = await split((alternate.ref as HerdrRef).pane); }
            catch (retryError) { if (!(retryError instanceof HerdrCallError && retryError.kind === "gone")) throw retryError; }
          }
        }
      }
      pane ??= await newTab();
    } else {
      pane = await newTab();
    }
    const ref: HerdrRef = { session, workspace: pane.workspace_id, tab: pane.tab_id, pane: pane.pane_id, terminal: pane.terminal_id };
    const path = join(o.runsDir, `${h.runId}.${h.n}.launch.sh`);
    const words = [...Object.entries(h.env).map(([k, v]) => `${k}=${v}`), ...h.argv].map(shQuote);
    writeFileSync(path, `rm -- "$0"\nexec env -i ${words.join(" ")}\n`, { mode: 0o600 });
    try { await call(session, ["pane", "run", pane.pane_id, `exec sh ${shQuote(path)}`]); }
    catch (error) { rmSync(path, { force: true }); throw error; }
    try { await call(session, ["pane", "rename", pane.pane_id, h.label === "--clear" ? " --clear" : h.label]); }
    catch { /* Pane naming is best effort. */ }
    return { ref, screen, createdAt: now() };
  }

  return {
    name: "herdr",
    capabilities: new Set(["agent", "notify", "worktree"]),
    async openWorktree({ path, label, mainCheckout }) {
      const session = o.env.HERDR_SESSION || null;
      const result = await call(session, ["worktree", "open", "--path", path, "--cwd", mainCheckout, "--label", label, "--no-focus"]);
      const workspaceId = result?.result?.workspace?.workspace_id;
      if (typeof workspaceId !== "string" || !workspaceId) throw new HerdrCallError("malformed herdr worktree response", "error");
      const root = result?.result?.root_pane?.terminal_id;
      return { session, workspace: workspaceId, created: result?.result?.already_open === false, ...(typeof root === "string" && root ? { root } : {}) } satisfies HerdrWorkspaceRef;
    },
    async openWorkspace({ cwd, label }) {
      const session = o.env.HERDR_SESSION || null;
      const prior = ((await call(session, ["workspace", "list"]))?.result?.workspaces ?? []) as Array<{ workspace_id: string; label: string }>;
      const result = await call(session, ["workspace", "create", "--label", label, "--cwd", cwd, "--no-focus"]);
      const workspaceId = result?.result?.workspace?.workspace_id;
      if (typeof workspaceId !== "string" || !workspaceId) throw new HerdrCallError("malformed herdr workspace response", "error");
      const existing = prior.find(w => w.workspace_id === workspaceId);
      const created = !existing && result?.result?.already_open !== true;
      if (!created && existing && typeof existing.label === "string") {
        try { await call(session, ["workspace", "rename", workspaceId, existing.label]); } catch { /* best effort */ }
      }
      const root = result?.result?.root_pane?.terminal_id;
      return { session, workspace: workspaceId, created, ...(created && typeof root === "string" && root ? { root } : {}) } satisfies HerdrWorkspaceRef;
    },
    async findController({ cwd, label }) {
      const session = o.env.HERDR_SESSION || null;
      try {
        const [tabsResult, allPanes] = await Promise.all([call(session, ["tab", "list"]), panes(session)]);
        const tabs = new Set((tabsResult.result.tabs as Array<{ tab_id: string; label: string }>).filter(t => t.label === label).map(t => t.tab_id));
        const pane = allPanes.find(p => tabs.has(p.tab_id) && p.cwd === cwd && typeof p.agent === "string" && p.agent.trim() !== "");
        return pane ? { session, workspace: pane.workspace_id, tab: pane.tab_id, pane: pane.pane_id, terminal: pane.terminal_id } satisfies HerdrRef : undefined;
      } catch (error) {
        if (error instanceof HerdrCallError) return undefined;
        throw error;
      }
    },
    async findTab({ cwd, label, workspace: value }) {
      const scoped = isWorkspaceRef(value) ? value : undefined;
      const session = scoped?.session ?? (o.env.HERDR_SESSION || null);
      const workspaceId = scoped?.workspace;
      const [tabsResult, allPanes] = await Promise.all([
        call(session, workspaceId ? ["tab", "list", "--workspace", workspaceId] : ["tab", "list"]),
        panes(session, workspaceId),
      ]);
      const tabs = new Set((tabsResult.result.tabs as Array<{ tab_id: string; label: string }>)
        .filter(tab => tab.label === label)
        .map(tab => tab.tab_id));
      const sameCwd = (paneCwd: unknown): boolean => {
        if (typeof paneCwd !== "string") return false;
        if (paneCwd === cwd) return true;
        try { return realpathSync(paneCwd) === realpathSync(cwd); }
        catch { return false; }
      };
      const pane = allPanes.find(p => tabs.has(p.tab_id) && sameCwd(p.cwd));
      return pane ? { session, workspace: pane.workspace_id, tab: pane.tab_id, pane: pane.pane_id, terminal: pane.terminal_id } satisfies HerdrRef : undefined;
    },
    async openTab({ cwd, label, command, workspace: value }) {
      if (!isWorkspaceRef(value)) throw new Error("malformed herdr workspace ref");
      const result = await call(value.session, ["tab", "create", "--workspace", value.workspace, "--label", label, "--cwd", cwd, "--no-focus"]);
      const pane = result?.result?.root_pane;
      if (typeof pane?.pane_id !== "string") throw new HerdrCallError("malformed herdr tab response", "error");
      await call(value.session, ["pane", "run", pane.pane_id, command]);
      return { session: value.session, workspace: value.workspace, tab: pane.tab_id, pane: pane.pane_id, terminal: pane.terminal_id } satisfies HerdrRef;
    },
    async startController(value, opts) {
      if (!isWorkspaceRef(value)) throw new Error("malformed herdr workspace ref");
      let root: any;
      if (value.created === true) {
        const listed = await panes(value.session, value.workspace);
        root = value.root ? listed.find(p => p.terminal_id === value.root && typeof p.pane_id === "string") : undefined;
        if (!root) {
          const tabs = (await call(value.session, ["tab", "list", "--workspace", value.workspace]))?.result?.tabs as Array<{ tab_id: string; number: number }> | undefined;
          const first = tabs?.filter(t => typeof t.tab_id === "string" && Number.isFinite(t.number)).sort((a, b) => a.number - b.number)[0];
          root = first && listed.filter(p => p.tab_id === first.tab_id && typeof p.pane_id === "string")
            .sort((a, b) => a.pane_id.localeCompare(b.pane_id))[0];
        }
      } else {
        root = (await call(value.session, ["tab", "create", "--workspace", value.workspace, "--label", opts.label ?? "controller", "--cwd", opts.cwd, "--no-focus"]))?.result?.root_pane;
      }
      if (!root || typeof root.pane_id !== "string" || typeof root.tab_id !== "string" || typeof root.terminal_id !== "string") throw new Error(`no root pane in herdr workspace ${value.workspace}`);
      if (value.created === true && opts.label) {
        try { await call(value.session, ["tab", "rename", root.tab_id, opts.label]); } catch { /* best effort */ }
      }
      const paneRef: HerdrRef = { session: value.session, workspace: value.workspace, tab: root.tab_id, pane: root.pane_id, terminal: root.terminal_id };
      const script = join(o.runsDir, `start-${value.workspace}-${now()}-${randomUUID()}.launch.sh`);
      const words = [...Object.entries(opts.env).map(([k, v]) => `${k}=${v}`), ...opts.argv].map(shQuote);
      mkdirSync(o.runsDir, { recursive: true });
      writeFileSync(script, `rm -- "$0"\ncd ${shQuote(opts.cwd)}\nexec env ${words.join(" ")}\n`, { mode: 0o600 });
      try { await call(value.session, ["pane", "run", root.pane_id, `exec sh ${shQuote(script)}`]); }
      catch (error) {
        rmSync(script, { force: true });
        if (value.created !== true) try { await call(value.session, ["pane", "close", root.pane_id]); } catch { /* best effort */ }
        throw error;
      }
      return paneRef;
    },
    async closeWorktree(value) {
      if (!isWorkspaceRef(value)) return "gone";
      try {
        await call(value.session, ["workspace", "close", value.workspace]);
        return "closed";
      } catch (error) {
        if (error instanceof HerdrCallError && error.kind === "gone") return "gone";
        throw error instanceof MuxUnavailable ? error : new MuxUnavailable(String(error));
      }
    },
    async host(h) {
      const worktree = isWorkspaceRef(h.workspace) ? h.workspace : null;
      const session = worktree ? worktree.session : (o.env.HERDR_SESSION || null);
      try {
        const ws = worktree?.workspace ?? await workspace(session, o.env.HERDR_WORKSPACE_ID, h.cwd);
        const namespace = `herdr:${session ?? "default"}:${ws}`;
        const pane = await o.store.panes.claim(namespace, h.runId, h.n,
          () => listLive(session, ws), screen => create(session, ws, screen, h));
        return pane.ref;
      } catch (error) {
        if (error instanceof HerdrCallError && error.kind === "gone") throw new MuxUnavailable(error.message);
        throw error;
      }
    },
    async alive(value) {
      if (!isRef(value)) throw new MuxUnavailable("malformed herdr pane ref");
      try { return (await resolvePane(value)) !== null; }
      catch (error) { throw error instanceof MuxUnavailable ? error : new MuxUnavailable(String(error)); }
    },
    async close(value) {
      if (!isRef(value)) return "gone";
      try {
        const pane = await resolvePane(value);
        if (!pane) return "gone";
        await call(value.session, ["pane", "close", pane]);
        return "closed";
      } catch (error) {
        if (error instanceof HerdrCallError && error.kind === "gone") return "gone";
        throw error instanceof MuxUnavailable ? error : new MuxUnavailable(String(error));
      }
    },
    async label(value, text) {
      if (!isRef(value)) return;
      try {
        const pane = await resolvePane(value);
        if (pane) await call(value.session, ["pane", "rename", pane, text === "--clear" ? " --clear" : text]);
      } catch { /* Best effort. */ }
    },
    async agentEvent(value, event) {
      if (!isRef(value)) return;
      if (!Object.hasOwn(HERDR_EVENT_STATE, event.event)) return;
      const state = HERDR_EVENT_STATE[event.event]!;
      try {
        const pane = await resolvePane(value);
        if (!pane) return;
        if (state === "release") await call(value.session, ["pane", "release-agent", pane, "--source", "maestro", "--agent", event.source]);
        else await call(value.session, ["pane", "report-agent", pane, "--source", "maestro", "--agent", event.source, "--state", state]);
      } catch { /* Best effort. */ }
    },
    async notify(value, notice) {
      if (!isRef(value)) return;
      const sound = notice.level === "warning" ? "request" : "done";
      try { await call(value.session, ["notification", "show", notice.title, "--body", notice.body, "--sound", sound]); }
      catch { /* Best effort. */ }
    },
  };
}
