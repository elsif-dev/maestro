import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { LivePane } from "../store/panes.ts";
import type { Store } from "../store/store.ts";
import { classify, TIMEOUT_EXIT } from "./herdr-errors.ts";
import { ControllerReplacementAborted, MuxUnavailable, type ControllerAgentState, type Multiplexer, type PaneProcessInfo } from "./mux.ts";

export type HerdrRef = { session: string | null; workspace: string; tab: string; pane: string; terminal: string };
export type HerdrWorkspaceRef = { session: string | null; workspace: string; root?: string; created?: boolean };

const TIMEOUT_MS = 12_000;
const RESTART_WAIT_MS = 15_000;
const RESTART_POLL_MS = 100;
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

function sameCwd(paneCwd: unknown, cwd: string): boolean {
  if (typeof paneCwd !== "string") return false;
  if (paneCwd === cwd) return true;
  try { return realpathSync(paneCwd) === realpathSync(cwd); }
  catch { return false; }
}

export function shQuote(s: string): string { return `'${s.replaceAll("'", "'\\''")}'`; }

export function herdrMux(o: { env: Record<string, string>; store: Store; runsDir: string; bin?: string; now?: () => number; sleep?: (ms: number) => Promise<void>; readProcStat?: (path: string) => string; restartWaitMs?: number }): Multiplexer {
  const bin = o.bin ?? "herdr";
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const readProcStat = o.readProcStat ?? ((path: string) => readFileSync(path, "utf8"));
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

  async function paneGet(ref: HerdrRef): Promise<any | undefined> {
    try {
      const result = await call(ref.session, ["pane", "get", ref.pane]);
      const pane = result?.result?.pane;
      if (!pane || pane.pane_id !== ref.pane || pane.workspace_id !== ref.workspace || pane.tab_id !== ref.tab || pane.terminal_id !== ref.terminal) return undefined;
      return pane;
    } catch (error) {
      if (error instanceof HerdrCallError && error.kind === "gone") return undefined;
      throw error;
    }
  }

  function processStart(pid: number): string | undefined {
    try {
      const stat = readProcStat(`/proc/${pid}/stat`);
      const end = stat.lastIndexOf(")");
      if (end < 0) return undefined;
      const start = stat.slice(end + 1).trim().split(/\s+/)[19];
      return start || undefined;
    } catch { return undefined; }
  }

  /**
   * The pane's Claude process. Kickoff and reboot-restored panes run a shell that starts
   * `claude` as a child, and Claude keys its session file by its own PID, so prefer the
   * foreground `claude` process that leads the foreground process group over the shell PID.
   */
  function claudePid(info: { shell_pid: number; foreground_process_group_id?: unknown; foreground_processes?: unknown }): number {
    const rows = Array.isArray(info.foreground_processes) ? info.foreground_processes as Array<{ pid?: unknown; name?: unknown; argv?: unknown }> : [];
    const claude = rows.filter(row => Number.isSafeInteger(row?.pid) && (row.pid as number) > 0 &&
      (row.name === "claude" || (Array.isArray(row.argv) && typeof row.argv[0] === "string" && basename(row.argv[0]) === "claude")))
      .map(row => row.pid as number);
    if (claude.includes(info.shell_pid)) return info.shell_pid;
    // Only the foreground group leader is the pane's conversation; a Claude elsewhere in the group is not.
    return claude.find(pid => pid === info.foreground_process_group_id) ?? info.shell_pid;
  }

  async function processInfo(ref: HerdrRef): Promise<PaneProcessInfo | undefined> {
    const current = await paneGet(ref);
    if (!current) return undefined;
    try {
      const result = await call(ref.session, ["pane", "process-info", "--pane", ref.pane]);
      const info = result?.result?.process_info;
      if (!Number.isSafeInteger(info?.shell_pid) || info.shell_pid < 1 || info.pane_id !== ref.pane) return undefined;
      const pane = current;
      const session = pane.agent_session;
      const pid = claudePid(info);
      const start = processStart(pid);
      return {
        pid,
        ...(start === undefined ? {} : { procStart: start }),
        ...(session?.agent === "claude" && session.kind === "id" && typeof session.value === "string" ? { agentSessionId: session.value } : {}),
      };
    } catch (error) {
      if (error instanceof HerdrCallError && error.kind === "gone") return undefined;
      throw error;
    }
  }

  async function controllerState(ref: HerdrRef): Promise<ControllerAgentState> {
    const pane = await paneGet(ref);
    const state = pane?.agent_status;
    return state === "idle" || state === "working" || state === "blocked" ? state : state === "done" ? "idle" : "unknown";
  }

  function launchScript(cwd: string, argv: string[], launchEnv: Record<string, string>, prefix = "start"): string {
    const script = join(o.runsDir, `${prefix}-${now()}-${randomUUID()}.launch.sh`);
    const words = [...Object.entries(launchEnv).map(([k, v]) => `${k}=${v}`), ...argv].map(shQuote);
    mkdirSync(o.runsDir, { recursive: true });
    writeFileSync(script, `rm -- "$0"\ncd ${shQuote(cwd)}\nexec env ${words.join(" ")}\n`, { mode: 0o600 });
    return script;
  }

  async function listLive(session: string | null, workspaceId: string, screen?: string): Promise<LivePane[]> {
    const [tabsResult, allPanes] = await Promise.all([
      call(session, ["tab", "list", "--workspace", workspaceId]), panes(session, workspaceId),
    ]);
    const tabRows = tabsResult.result.tabs as Array<{ tab_id: string; label: string; number: number }>;
    const firstQueueTab = screen === "merge-queue"
      ? tabRows.filter(tab => tab.label === screen).sort((a, b) => a.number - b.number)[0]?.tab_id
      : undefined;
    const tabs = new Map<string, string>();
    for (const tab of tabRows) {
      if (screen === "merge-queue" && tab.label === screen && tab.tab_id !== firstQueueTab) continue;
      if (WORKER_TAB.test(tab.label) || tab.label === "merge-queue") tabs.set(tab.tab_id, tab.label);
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
      if (!pane && screen === "merge-queue") throw new MuxUnavailable("merge-queue tab has no usable pane");
      pane ??= await newTab();
    } else {
      pane = await newTab();
    }
    return runPane(session, pane, screen, h);
  }

  async function runPane(session: string | null, pane: any, screen: string, h: Parameters<Multiplexer["host"]>[0]): Promise<LivePane> {
    const ref: HerdrRef = { session, workspace: pane.workspace_id, tab: pane.tab_id, pane: pane.pane_id, terminal: pane.terminal_id };
    const path = join(o.runsDir, `${h.runId}.${h.n}.launch.sh`);
    const words = [...Object.entries(h.env).map(([k, v]) => `${k}=${v}`), ...h.argv].map(shQuote);
    const keepTranscript = screen === "merge-queue";
    mkdirSync(o.runsDir, { recursive: true });
    writeFileSync(path, keepTranscript
      ? `rm -- "$0"\nenv -i ${words.join(" ")}\nstatus=$?\nprintf '%s\\n' '[merge-queue] driver exited; transcript kept'\nexit "$status"\n`
      : `rm -- "$0"\nexec env -i ${words.join(" ")}\n`, { mode: 0o600 });
    try { await call(session, ["pane", "run", pane.pane_id, `${keepTranscript ? "" : "exec "}sh ${shQuote(path)}`]); }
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
        const listed = tabsResult.result.tabs as Array<{ tab_id: string; workspace_id: string; label: string; number: number }>;
        const tabs = new Set(listed.filter(t => t.label === label).map(t => t.tab_id));
        if (label === "controller") {
          // Before #177 start_work left a new worktree's root tab with herdr's default numeric label.
          const roots = new Map<string, { tab_id: string; label: string; number: number }>();
          for (const t of listed) {
            const prior = roots.get(t.workspace_id);
            if (!prior || t.number < prior.number) roots.set(t.workspace_id, t);
          }
          const legacy = new Set([...roots.values()].filter(t => /^\d+$/.test(t.label)).map(t => t.tab_id));
          const ambiguous = new Set([...legacy].filter(id => allPanes.filter(p => p.tab_id === id).length > 1));
          for (const id of legacy) if (!ambiguous.has(id)) tabs.add(id);
          const agentAt = (p: any) => sameCwd(p.cwd, cwd) && typeof p.agent === "string" && p.agent.trim() !== "";
          // A split legacy root tab cannot tell its controller from another agent: neither live nor absent.
          if (!allPanes.some(p => tabs.has(p.tab_id) && agentAt(p)) && allPanes.some(p => ambiguous.has(p.tab_id) && agentAt(p))) return { state: "unknown" };
        }
        const pane = allPanes.find(p => tabs.has(p.tab_id) && sameCwd(p.cwd, cwd) && typeof p.agent === "string" && p.agent.trim() !== "");
        return pane
          ? { state: "live", ref: { session, workspace: pane.workspace_id, tab: pane.tab_id, pane: pane.pane_id, terminal: pane.terminal_id } satisfies HerdrRef }
          : { state: "absent" };
      } catch (error) {
        if (error instanceof HerdrCallError) return { state: error.kind === "gone" ? "absent" : "unknown" };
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
      const pane = allPanes.find(p => tabs.has(p.tab_id) && sameCwd(p.cwd, cwd));
      return pane ? { session, workspace: pane.workspace_id, tab: pane.tab_id, pane: pane.pane_id, terminal: pane.terminal_id } satisfies HerdrRef : undefined;
    },
    async findWorkspaceForCwd(cwd) {
      let target: string;
      try { target = realpathSync.native(cwd); } catch { return undefined; }
      try {
        const sessionsResult = await call(null, ["session", "list", "--json"]);
        const listed = sessionsResult?.sessions;
        if (!Array.isArray(listed)) return undefined;
        const running = (listed as Array<{ name?: unknown; default?: unknown; running?: unknown; socket_path?: unknown }>)
          .filter((item): item is { name: string; default?: unknown; running: true; socket_path?: unknown } =>
            item?.running === true && typeof item.name === "string" && item.name.length > 0);
        const sessions: Array<string | null> = [...new Set(running.map(item => item.default === true ? null : item.name))];
        const preferred = o.env.HERDR_SOCKET_PATH
          ? running.find(item => item.socket_path === o.env.HERDR_SOCKET_PATH)
          : undefined;
        const preferredSession = preferred ? (preferred.default === true ? null : preferred.name) : undefined;
        const matches: Array<{ session: string | null; workspace: string }> = [];
        for (const session of sessions) {
          const [workspacesResult, paneList] = await Promise.all([call(session, ["workspace", "list"]), panes(session)]);
          const workspaces = workspacesResult?.result?.workspaces;
          if (!Array.isArray(workspaces) || !Array.isArray(paneList)) return undefined;
          const matching = new Set<string>();
          for (const pane of paneList) {
            if (typeof pane?.workspace_id !== "string" || typeof pane?.cwd !== "string") continue;
            try { if (realpathSync.native(pane.cwd) === target) matching.add(pane.workspace_id); } catch { /* Unverifiable cwd is not a match. */ }
          }
          for (const workspace of workspaces) {
            if (typeof workspace?.workspace_id === "string" && matching.has(workspace.workspace_id))
              matches.push({ session, workspace: workspace.workspace_id });
          }
        }
        matches.sort((a, b) => Number(b.session === preferredSession) - Number(a.session === preferredSession) ||
          (a.session ?? "").localeCompare(b.session ?? "") || a.workspace.localeCompare(b.workspace));
        return matches[0];
      } catch { return undefined; }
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
      if (value.created === true) {
        try { await call(value.session, ["tab", "rename", root.tab_id, opts.label ?? "controller"]); } catch { /* best effort */ }
      }
      const paneRef: HerdrRef = { session: value.session, workspace: value.workspace, tab: root.tab_id, pane: root.pane_id, terminal: root.terminal_id };
      const script = launchScript(opts.cwd, opts.argv, opts.env, `start-${value.workspace}`);
      try { await call(value.session, ["pane", "run", root.pane_id, `exec sh ${shQuote(script)}`]); }
      catch (error) {
        rmSync(script, { force: true });
        if (value.created !== true) try { await call(value.session, ["pane", "close", root.pane_id]); } catch { /* best effort */ }
        throw error;
      }
      return paneRef;
    },
    async controllerState(value) {
      if (!isRef(value)) return "unknown";
      return controllerState(value);
    },
    async paneProcessInfo(value) {
      if (!isRef(value)) return undefined;
      return processInfo(value);
    },
    async replaceController(value, opts) {
      if (!isRef(value)) throw new Error("malformed herdr pane ref");
      const old = await paneGet(value);
      if (!old) throw new Error("old controller pane changed");
      const oldInfo = await processInfo(value);
      if (!oldInfo) throw new Error("old controller process is unavailable");
      if (await controllerState(value) !== "idle") throw new Error("old controller is not idle");

      const split = await call(value.session, ["pane", "split", value.pane, "--direction", "right", "--cwd", opts.cwd]);
      const splitPane = split?.result?.pane;
      if (typeof splitPane?.pane_id !== "string" || typeof splitPane?.terminal_id !== "string" ||
        typeof splitPane?.workspace_id !== "string" || typeof splitPane?.tab_id !== "string") throw new Error("malformed herdr split response");
      const newRef: HerdrRef = { session: value.session, workspace: splitPane.workspace_id, tab: splitPane.tab_id, pane: splitPane.pane_id, terminal: splitPane.terminal_id };
      if (newRef.workspace !== value.workspace || newRef.tab !== value.tab) {
        try { await call(value.session, ["pane", "close", newRef.pane]); } catch { /* best effort */ }
        throw new Error("replacement pane is outside the controller workspace slot");
      }

      const beforeExit = await processInfo(value);
      if (!beforeExit || beforeExit.pid !== oldInfo.pid || await controllerState(value) !== "idle") {
        try { await call(value.session, ["pane", "close", newRef.pane]); } catch { /* best effort */ }
        throw new Error("old controller changed or is no longer idle");
      }

      const abortReason = await opts.beforeExit?.();
      if (abortReason) {
        try { await call(value.session, ["pane", "close", newRef.pane]); } catch { /* best effort */ }
        throw new ControllerReplacementAborted(abortReason);
      }

      try {
        await call(value.session, ["pane", "send-text", value.pane, "/exit"]);
        await call(value.session, ["pane", "send-keys", value.pane, "Enter"]);
      } catch (error) {
        try { await call(value.session, ["pane", "close", newRef.pane]); } catch { /* best effort */ }
        throw error;
      }

      const waitMs = o.restartWaitMs ?? RESTART_WAIT_MS;
      const deadline = now() + waitMs;
      let ended = false;
      while (now() <= deadline) {
        try {
          const current = await processInfo(value);
          if (!current || current.pid !== oldInfo.pid) { ended = true; break; }
        } catch (error) {
          if (error instanceof HerdrCallError && error.kind === "gone") { ended = true; break; }
          try { await call(value.session, ["pane", "close", newRef.pane]); } catch { /* best effort */ }
          throw error;
        }
        await sleep(RESTART_POLL_MS);
      }
      if (!ended) {
        try { await call(value.session, ["pane", "close", newRef.pane]); } catch { /* best effort */ }
        throw new Error("old controller did not exit");
      }
      if (await paneGet(value)) {
        try { await call(value.session, ["pane", "close", value.pane]); }
        catch (error) { if (!(error instanceof HerdrCallError && error.kind === "gone")) throw error; }
      }

      const script = launchScript(opts.cwd, ["claude", "--resume", opts.sessionId], opts.env, `start-${value.workspace}`);
      try {
        await call(value.session, ["pane", "run", newRef.pane, `exec sh ${shQuote(script)}`]);
      } catch (error) {
        rmSync(script, { force: true });
        throw error;
      }
      const verifyDeadline = now() + waitMs;
      while (now() <= verifyDeadline) {
        const pane = await paneGet(newRef);
        const session = pane?.agent_session;
        if (pane?.agent === "claude" && session?.agent === "claude" && session.kind === "id" && session.value === opts.sessionId) {
          try { await call(value.session, ["pane", "read", newRef.pane, "--source", "recent", "--lines", "1"]); } catch { /* Agent identity is the readiness signal. */ }
          return { pane: newRef };
        }
        await sleep(RESTART_POLL_MS);
      }
      throw new Error(`old controller exited, but replacement did not report session ${opts.sessionId}; manual recovery: cd ${opts.cwd} && claude --resume ${opts.sessionId}`);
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
      if (h.screen === "merge-queue" && !worktree) throw new MuxUnavailable("merge-queue requires an existing workspace ref");
      const session = worktree ? worktree.session : (o.env.HERDR_SESSION || null);
      try {
        const ws = worktree?.workspace ?? await workspace(session, o.env.HERDR_WORKSPACE_ID, h.cwd);
        if (h.screen === "merge-queue") {
          const prior = o.store.mergeQueue.lock();
          const live = await listLive(session, ws, h.screen);
          const owned = prior?.pane_ref === undefined ? undefined : live.find(p => JSON.stringify(p.ref) === JSON.stringify(prior.pane_ref));
          if (owned && prior?.driver_pid && prior.driver_start &&
            await h.priorGone?.({ runId: prior.driver_id ?? "", n: 0, pid: prior.driver_pid, pidStart: Number(prior.driver_start) }) === true) {
            const ref = owned.ref as HerdrRef;
            return (await runPane(session, { workspace_id: ws, tab_id: ref.tab, pane_id: ref.pane, terminal_id: ref.terminal }, h.screen, h)).ref;
          }
          return (await create(session, ws, h.screen, h)).ref;
        }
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
