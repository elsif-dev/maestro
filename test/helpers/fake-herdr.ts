import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type FakeHerdrState = {
  frozen: boolean; nextId: number; nextWorkspaceId: number;
  workspaces: Array<{ id: string; label: string; nextTab: number; nextPane: number; worktreePath?: string }>;
  worktreeOpens?: Array<{ path: string; cwd: string; label: string }>;
  tabs: Array<{ id: string; workspace: string; label: string; number: number }>;
  panes: Array<{ id: string; tab: string; workspace: string; terminal: string; cwd: string; label?: string; pid?: number; typed: string[]; foreground?: { pgid: number; processes: Array<{ pid: number; name: string; argv: string[] }> } }>;
  agents: Record<string, { agent: string; state: string; source: string }>;
  notifications: Array<{ title: string; body: string; sound: string }>;
  launchModes?: Record<string, number>;
  failNextRun?: boolean;
  failNextSplit?: boolean;
  keepControllerOnExit?: boolean;
  failNextRename?: boolean;
  removeOnNextSplit?: "pane" | "tab";
  malformedNext?: boolean;
  reuseWorkspaceCwd?: string;
  sessions?: Record<string, Omit<FakeHerdrState, "sessions">>;
  sessionRunning?: Record<string, boolean>;
};

function locked<T>(path: string, fn: () => T): T {
  const wait = new Int32Array(new SharedArrayBuffer(4));
  while (true) {
    try { mkdirSync(path); break; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; Atomics.wait(wait, 0, 0, 10); }
  }
  try { return fn(); } finally { rmSync(path, { recursive: true, force: true }); }
}

export function fakeHerdr(dir: string): {
  bin: string; state(): FakeHerdrState; calls(): Array<{ argv: string[]; env: Record<string, string> }>;
  move(paneId: string, session?: string): string; listPaneFirst(paneId: string, session?: string): void; freeze(): void; failRunOnce(): void; failSplitOnce(): void; keepControllerOnExit(keep: boolean): void; failRenameOnce(): void; removeOnNextSplit(kind: "pane" | "tab"): void; closeWorkspace(id: string, session?: string): void; malformedOnce(): void; reuseWorkspaceFor(cwd: string): void; setForeground(paneId: string, pgid: number, processes: Array<{ pid: number; name: string; argv: string[] }>): void; setSessionRunning(name: string, running: boolean): void;
} {
  mkdirSync(dir, { recursive: true });
  const bin = join(dir, "herdr"), statePath = join(dir, "state.json"), lockPath = join(dir, "state.lock"), callsPath = statePath + ".calls";
  if (!existsSync(statePath)) writeFileSync(statePath, JSON.stringify({ frozen: false, nextId: 1, nextWorkspaceId: 1, workspaces: [], tabs: [], panes: [], agents: {}, notifications: [] } satisfies FakeHerdrState));
  if (!existsSync(callsPath)) writeFileSync(callsPath, "");
  const script = String.raw`#!/usr/bin/env node
const fs = require('node:fs'), cp = require('node:child_process');
const statePath = ${JSON.stringify(statePath)}, lockPath = ${JSON.stringify(lockPath)}, callsPath = ${JSON.stringify(callsPath)};
function locked(fn) { const wait = new Int32Array(new SharedArrayBuffer(4)); while (true) { try { fs.mkdirSync(lockPath); break; } catch (e) { if (e.code !== 'EEXIST') throw e; Atomics.wait(wait, 0, 0, 10); } } try { const s = JSON.parse(fs.readFileSync(statePath, 'utf8')); const result = fn(s); fs.writeFileSync(statePath, JSON.stringify(s)); return result; } finally { fs.rmSync(lockPath, { recursive: true, force: true }); } }
function alive(pid) { if (!(pid > 0)) return false; try { return fs.readFileSync('/proc/' + pid + '/stat', 'utf8').split(')').pop().trim().split(' ')[0] !== 'Z'; } catch { try { process.kill(pid, 0); return true; } catch { return false; } } }
function prune(s) { for (const p of [...s.panes]) if (p.pid && !alive(p.pid)) { s.panes = s.panes.filter(x => x !== p); delete s.agents[p.terminal]; } }
const all = process.argv.slice(2);
const session = all[0] === '--session' ? all[1] : undefined;
const args = all[0] === '--session' ? all.slice(2) : all;
const option = name => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
const ok = result => ({ result });
const list = (kind, rows) => ({ id: 'cli:' + kind + ':list', result: { [kind + 's']: rows, type: kind + '_list' } });
const error = (code, message, id) => ({ error: { code, message }, id, exit: 1 });
const gone = (kind, id, op) => error(kind + '_not_found', kind + ' ' + id + ' not found', 'cli:' + op);
const usage = message => ({ usage: message || 'invalid invocation', exit: 2 });
function workspace(s, id) { return s.workspaces.find(x => x.id === id); }
function tab(s, id) { return s.tabs.find(x => x.id === id); }
function pane(s, id) { return s.panes.find(x => x.id === id); }
function paneJSON(s, p) { const agent = s.agents[p.terminal]; const title = 'user@host:' + p.cwd; return { pane_id: p.id, tab_id: p.tab, workspace_id: p.workspace, terminal_id: p.terminal, cwd: p.cwd, foreground_cwd: p.cwd, focused: false, revision: 1, scroll: { max_offset_from_bottom: 0, offset_from_bottom: 0, viewport_rows: 83 }, terminal_title: title, terminal_title_stripped: title, ...(p.label === undefined ? {} : { label: p.label }), ...(agent ? { agent: agent.agent, agent_status: agent.state, ...(agent.agent === 'claude' ? { agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: agent.sessionId || 'fake-session-id' } } : {}) } : { agent_status: 'unknown' }) }; }
function tabJSON(s, t) { return { tab_id: t.id, workspace_id: t.workspace, label: t.label, number: t.number, pane_count: s.panes.filter(p => p.tab === t.id).length, focused: t.number === 1, agent_status: 'unknown' }; }
function workspaceJSON(w) { return { workspace_id: w.id, label: w.label }; }
function listedWorkspaceJSON(s, w, number) { const tabs = s.tabs.filter(t => t.workspace === w.id); const paneCount = s.panes.filter(p => p.workspace === w.id).length; const path = s.panes.find(p => p.workspace === w.id)?.cwd || ''; return { ...workspaceJSON(w), active_tab_id: tabs[0]?.id, agent_status: 'unknown', focused: number === 1, number, pane_count: paneCount, tab_count: tabs.length, worktree: { checkout_path: path, is_linked_worktree: !!w.worktreePath, repo_key: '', repo_name: '', repo_root: path } }; }
function newWorkspace(s, label, cwd, worktreePath) { const id = 'w' + s.nextWorkspaceId++; const w = { id, label, nextTab: 1, nextPane: 1, ...(worktreePath ? { worktreePath } : {}) }; s.workspaces.push(w); return { w, made: addTab(s, w, '1', cwd) }; }
function addPane(s, t, cwd) { const w = workspace(s, t.workspace); const p = { id: w.id + ':p' + w.nextPane++, tab: t.id, workspace: w.id, terminal: 'term_' + (s.nextId++).toString(16), cwd, typed: [] }; s.panes.push(p); return p; }
function addTab(s, w, label, cwd) { const number = w.nextTab++; const t = { id: w.id + ':t' + number, workspace: w.id, label, number }; s.tabs.push(t); return { tab: t, root: addPane(s, t, cwd) }; }
function parseScript(command) { const match = /^exec sh '((?:[^']|'\\'')*)'$/.exec(command); return match ? match[1].replace(/'\\''/g, "'") : null; }
function value(s) {
 const [scope, action, target] = args; const cwd = option('--cwd') || process.cwd();
 if (scope === 'session' && action === 'list') { const sessions = [{ name: 'default', default: true, running: !s.frozen, session_dir: '/home/user/.config/herdr', socket_path: '/home/user/.config/herdr/herdr.sock' }, ...Object.keys(s.sessions || {}).map(name => ({ name, default: false, running: s.sessionRunning?.[name] !== false, session_dir: '/home/user/.config/herdr/sessions/' + name, socket_path: '/home/user/.config/herdr/sessions/' + name + '/herdr.sock' }))]; return args.includes('--json') ? { sessions } : { plainOutput: sessions.map(x => x.name + ' ' + (x.running ? 'running' : 'stopped')).join('\\n') }; }
 if (scope === 'workspace' && action === 'list') return list('workspace', s.workspaces.map((w, i) => listedWorkspaceJSON(s, w, i + 1)));
 if (scope === 'workspace' && action === 'create') { if (option('--label') === undefined || option('--cwd') === undefined) return usage(); const existing = s.reuseWorkspaceCwd === cwd && s.panes.find(p => p.cwd === cwd); let w = existing && workspace(s, existing.workspace); const made = w ? { tab: tab(s, existing.tab), root: existing } : (() => { const created = newWorkspace(s, option('--label'), cwd); w = created.w; return created.made; })(); w.label = option('--label'); return ok({ type: 'workspace_created', workspace: workspaceJSON(w), tab: tabJSON(s, made.tab), root_pane: paneJSON(s, made.root) }); }
 if (scope === 'worktree' && action === 'open') { const path = option('--path'), label = option('--label'); if (!path || option('--cwd') === undefined || label === undefined || !args.includes('--no-focus')) return usage(); s.worktreeOpens ||= []; s.worktreeOpens.push({ path, cwd, label }); if (!s.workspaces.some(w => !w.worktreePath)) newWorkspace(s, cwd.split('/').at(-1), cwd); let w = s.workspaces.find(w => w.worktreePath === path); const already_open = !!w; let made; if (w) { w.label = label; const t = s.tabs.find(t => t.workspace === w.id); made = { tab: t, root: s.panes.find(p => p.tab === t.id) }; } else ({ w, made } = newWorkspace(s, label, path, path)); const worktree = { checkout_path: path, is_linked_worktree: true, open_workspace_id: w.id }; return ok({ type: 'worktree_opened', already_open, workspace: { ...workspaceJSON(w), worktree }, tab: tabJSON(s, made.tab), root_pane: paneJSON(s, made.root), worktree }); }
 if (scope === 'workspace' && action === 'rename') { const w = workspace(s, target); if (!w) return gone('workspace', target, 'workspace:rename'); w.label = args[3] || ''; return ok({ workspace: workspaceJSON(w) }); }
 if (scope === 'workspace' && action === 'close') { const w = workspace(s, target); if (!w) return gone('workspace', target, 'workspace:close'); s.workspaces = s.workspaces.filter(x => x !== w); s.tabs = s.tabs.filter(t => t.workspace !== target); s.panes = s.panes.filter(p => p.workspace !== target); return ok({ type: 'ok' }); }
 if (scope === 'workspace' && action === 'get') { const w = workspace(s, target); return w ? ok({ workspace: workspaceJSON(w) }) : gone('workspace', target, 'workspace:get'); }
 if (scope === 'tab' && action === 'list') { const ws = option('--workspace'); if (ws && !workspace(s, ws)) return gone('workspace', ws, 'tab:list'); return list('tab', s.tabs.filter(t => !ws || t.workspace === ws).map(t => tabJSON(s, t))); }
 if (scope === 'tab' && action === 'create') { const ws = option('--workspace'), w = workspace(s, ws); if (!w) return gone('workspace', ws, 'tab:create'); if (option('--label') === undefined || option('--cwd') === undefined) return usage(); const made = addTab(s, w, option('--label'), cwd); return ok({ tab: tabJSON(s, made.tab), root_pane: paneJSON(s, made.root) }); }
 if (scope === 'tab' && action === 'get') { const t = tab(s, target); return t ? ok({ tab: tabJSON(s, t) }) : gone('tab', target, 'tab:get'); }
 if (scope === 'tab' && action === 'rename') { const t = tab(s, target); if (!t) return gone('tab', target, 'tab:rename'); t.label = args[3] || ''; return ok({ tab: tabJSON(s, t) }); }
 if (scope === 'pane' && action === 'list') { const ws = option('--workspace'); if (ws && !workspace(s, ws)) return gone('workspace', ws, 'pane:list'); return list('pane', s.panes.filter(p => !ws || p.workspace === ws).map(p => paneJSON(s, p))); }
 if (scope === 'pane' && action === 'get') { const p = pane(s, target); return p ? { id: 'cli:pane:get', result: { pane: paneJSON(s, p), type: 'pane_current' } } : gone('pane', target, 'pane:get'); }
 if (scope === 'pane' && action === 'process-info') { const p = pane(s, option('--pane')); if (!p) return gone('pane', option('--pane'), 'pane:process-info'); return { id: 'cli:pane:process_info', result: { process_info: { foreground_process_group_id: p.foreground ? p.foreground.pgid : p.pid || 1, foreground_processes: p.foreground ? p.foreground.processes.map(x => ({ ...x, cmdline: x.argv.join(' '), cwd: p.cwd })) : [], pane_id: p.id, shell_pid: p.pid || 1 }, type: 'pane_process_info' } }; }
 if (scope === 'pane' && action === 'read') { const p = pane(s, target); return p ? { id: 'cli:pane:read', result: { pane_id: p.id, text: p.typed.join(''), type: 'pane_read' } } : gone('pane', target, 'pane:read'); }
 if (scope === 'pane' && action === 'split') { if (s.failNextSplit) { s.failNextSplit = false; return error('pane_split_failed', 'injected pane split failure', 'cli:pane:split'); } if (s.removeOnNextSplit) { const p = pane(s, target); const kind = s.removeOnNextSplit; delete s.removeOnNextSplit; if (p) { s.panes = s.panes.filter(x => kind === 'tab' ? x.tab !== p.tab : x !== p); if (kind === 'tab') s.tabs = s.tabs.filter(x => x.id !== p.tab); } } const p = pane(s, target); if (!p) return gone('pane', target, 'pane:split'); if (option('--direction') !== 'right' || option('--cwd') === undefined) return usage(); return ok({ pane: paneJSON(s, addPane(s, tab(s, p.tab), cwd)) }); }
 if (scope === 'pane' && action === 'send-text') { const p = pane(s, target); if (!p) return gone('pane', target, 'pane:send-text'); p.typed.push(args.slice(3).join(' ')); if (args.slice(3).join(' ') === '/exit' && !s.keepControllerOnExit && p.foreground) { delete p.foreground; } else if (args.slice(3).join(' ') === '/exit' && !s.keepControllerOnExit) { if (p.pid) try { process.kill(p.pid, 'SIGTERM'); } catch {} p.pid = undefined; } return { silent: true }; }
 if (scope === 'pane' && action === 'send-keys') { const p = pane(s, target); if (!p) return gone('pane', target, 'pane:send-keys'); p.typed.push(args.slice(3).join(' ')); return { silent: true }; }
 if (scope === 'pane' && action === 'run') { const p = pane(s, target); if (!p) return gone('pane', target, 'pane:run'); const command = args[3], path = parseScript(command || ''); if (!command) return usage('invalid pane run command'); p.typed.push(command); if (path) { s.launchModes ||= {}; s.launchModes[path] = fs.statSync(path).mode & 0o777; } if (s.failNextRun) { s.failNextRun = false; return error('pane_run_failed', 'injected pane run failure', 'cli:pane:run'); } if (!path) return ok({ pane: paneJSON(s, p) }); try { const script = fs.readFileSync(path, 'utf8'); const session = script.match(/'--resume' '([^']+)'/)?.[1]; const child = session ? cp.spawn(process.execPath, ['-e', 'setTimeout(()=>{},30000)'], { cwd: p.cwd, stdio: 'ignore', detached: true }) : cp.spawn('sh', [path], { cwd: p.cwd, stdio: 'ignore', detached: true }); p.pid = child.pid; if (session) s.agents[p.terminal] = { source: 'herdr:claude', agent: 'claude', state: 'idle', sessionId: session }; child.unref(); } catch (e) { return error('pane_run_failed', String(e), 'cli:pane:run'); } return ok({ pane: paneJSON(s, p) }); }
 if (scope === 'pane' && action === 'rename') { if (s.failNextRename) { s.failNextRename = false; return error('rename_failed', 'injected rename failure', 'cli:pane:rename'); } const p = pane(s, target); if (!p) return gone('pane', target, 'pane:rename'); const label = args.slice(3).join(' '); if (label === '--clear') delete p.label; else p.label = label; return ok({ pane: paneJSON(s, p) }); }
 if (scope === 'pane' && action === 'close') { const p = pane(s, target); if (!p) return gone('pane', target, 'pane:close'); if (p.pid) try { process.kill(p.pid, 'SIGHUP'); } catch {} s.panes = s.panes.filter(x => x !== p); delete s.agents[p.terminal]; return ok({}); }
 if (scope === 'pane' && action === 'report-agent') { const p = pane(s, target); if (!p) return gone('pane', target, 'pane:report-agent'); const state = option('--state'); if (!['idle', 'working', 'blocked', 'done', 'unknown'].includes(state)) return { plain: 'Error: invalid pane agent state: ' + state + ' (expected idle, working, blocked, done, or unknown)', exit: 1 }; if (!option('--source') || !option('--agent')) return usage(); s.agents[p.terminal] = { source: option('--source'), agent: option('--agent'), state }; return { silent: true }; }
 if (scope === 'pane' && action === 'release-agent') { const p = pane(s, target); if (!p) return gone('pane', target, 'pane:release-agent'); const old = s.agents[p.terminal]; if (old && old.source === option('--source') && old.agent === option('--agent')) delete s.agents[p.terminal]; return { silent: true }; }
 if (scope === 'agent' && action === 'list') return ok({ agents: s.panes.flatMap(p => { const a = s.agents[p.terminal]; return a ? [{ agent: a.agent, agent_status: a.state, pane_id: p.id, terminal_id: p.terminal, source: a.source, tab_id: p.tab, workspace_id: p.workspace }] : []; }) });
 if (scope === 'notification' && action === 'show') { if (target === undefined || args[3] !== '--body' || args[4] === undefined || args[5] !== '--sound' || !['none', 'done', 'request'].includes(args[6])) return usage('unknown option: ' + (target || '')); s.notifications.push({ title: target, body: args[4], sound: args[6] }); return ok({ type: 'notification_show', shown: false, reason: 'disabled' }); }
 return usage();
}
try { const result = locked(root => { const s = session === undefined ? root : (root.sessions ||= {})[session] ||= { frozen: false, nextId: 1, nextWorkspaceId: 1, workspaces: [], tabs: [], panes: [], agents: {}, notifications: [] }; prune(s); fs.appendFileSync(callsPath, JSON.stringify({ argv: all, env: process.env }) + '\n'); if (root.frozen || s.frozen) return error('server_not_running', 'no herdr server is running', 'cli:' + args.slice(0, 2).join(':')); if (root.malformedNext || s.malformedNext) { if (session === undefined) root.malformedNext = false; else s.malformedNext = false; return { malformed: true }; } return value(s); }); if (result.exit) { process.stderr.write(result.exit === 2 ? result.usage + '\n' : result.plain ? result.plain + '\n' : JSON.stringify({ error: result.error, id: result.id }) + '\n'); process.exitCode = result.exit; } else if (result.malformed) process.stdout.write('not-json\n'); else if (result.plainOutput) process.stdout.write(result.plainOutput + '\n'); else if (!result.silent) process.stdout.write(JSON.stringify(result) + '\n'); } catch (e) { process.stderr.write(String(e) + '\n'); process.exitCode = 1; }
`;
  writeFileSync(bin, script); chmodSync(bin, 0o755);
  const state = (session?: string) => locked(lockPath, () => {
    const root = JSON.parse(readFileSync(statePath, "utf8")) as FakeHerdrState;
    const available = Object.keys(root.sessions ?? {});
    const selected = session ?? (root.workspaces.length === 0 && available.length === 1 ? available[0] : undefined);
    return (selected === undefined ? root : root.sessions?.[selected]) as FakeHerdrState;
  });
  const mutate = <T>(fn: (s: FakeHerdrState) => T, session?: string): T => locked(lockPath, () => {
    const root = JSON.parse(readFileSync(statePath, "utf8")) as FakeHerdrState;
    const available = Object.keys(root.sessions ?? {});
    const selected = session ?? (root.workspaces.length === 0 && available.length === 1 ? available[0] : undefined);
    const s = selected === undefined ? root : root.sessions?.[selected] as FakeHerdrState;
    const result = fn(s); writeFileSync(statePath, JSON.stringify(root)); return result;
  });
  return {
    bin, state,
    calls: () => locked(lockPath, () => readFileSync(callsPath, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as { argv: string[]; env: Record<string, string> })),
    move: (paneId, session) => mutate(s => { const p = s.panes.find(p => p.id === paneId); if (!p) throw new Error(`pane ${paneId} not found`); const w = s.workspaces.find(w => w.id === p.workspace)!; p.id = `${w.id}:p${w.nextPane++}`; return p.id; }, session),
    listPaneFirst: (paneId, session) => mutate(s => { const index = s.panes.findIndex(p => p.id === paneId); if (index < 0) throw new Error(`pane ${paneId} not found`); s.panes.unshift(s.panes.splice(index, 1)[0]!); }, session),
    freeze: () => mutate(s => { s.frozen = true; }),
    failRunOnce: () => mutate(s => { s.failNextRun = true; }),
    failSplitOnce: () => mutate(s => { s.failNextSplit = true; }),
    keepControllerOnExit: (keep) => mutate(s => { s.keepControllerOnExit = keep; }),
    failRenameOnce: () => mutate(s => { s.failNextRename = true; }),
    removeOnNextSplit: (kind) => mutate(s => { s.removeOnNextSplit = kind; }),
    malformedOnce: () => mutate(s => { s.malformedNext = true; }),
    reuseWorkspaceFor: (cwd) => mutate(s => { s.reuseWorkspaceCwd = cwd; }),
    setForeground: (paneId, pgid, processes) => mutate(s => { const p = s.panes.find(p => p.id === paneId); if (!p) throw new Error(`pane ${paneId} not found`); p.foreground = { pgid, processes }; }),
    setSessionRunning: (name, running) => locked(lockPath, () => {
      const root = JSON.parse(readFileSync(statePath, "utf8")) as FakeHerdrState;
      root.sessionRunning ||= {};
      root.sessionRunning[name] = running;
      writeFileSync(statePath, JSON.stringify(root));
    }),
    closeWorkspace: (id, session) => mutate(s => {
      s.workspaces = s.workspaces.filter(w => w.id !== id);
      s.tabs = s.tabs.filter(t => t.workspace !== id);
      s.panes = s.panes.filter(p => p.workspace !== id);
    }, session),
  };
}
