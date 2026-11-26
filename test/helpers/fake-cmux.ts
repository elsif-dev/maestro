import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type FakeTab = { id: string; terminal: string; name: string; dead: boolean };
export type FakePane = { id: string; _screen: string; active_tab: string | null; tabs: FakeTab[] };
export type FakeScreen = { id: string; workspace: string; name: string | null; panes: string[] };
export type FakeCmuxState = {
  frozen: boolean; nextId: number; retainDeadTabs: boolean;
  workspaces: Array<{ id: string; key: string; name: string }>;
  replay: Record<string, { workspace_id: string; screen_id?: string; pane_id?: string; tab_id?: string; terminal_id?: string; kind?: string }>;
  screenReplay: Record<string, { workspace_id: string; screen_id: string; pane_id: string; tab_id: string; terminal_id: string }>; screens: FakeScreen[]; panes: Record<string, FakePane>;
  procs: Record<string, { pid: number; pane: string; tab: string; cwd: string; name: string; command: string; dead: boolean }>;
  agents: Record<string, { id: string; terminal_id: string; state: string; source: string; extra?: { agent: string }; updated_at_ms: number }>;
  agentHistory: Record<string, string[]>;
  notifications: Array<{ id: string; title: string; body: string; level: string; created_at_ms: number }>;
};

/**
 * argv for a fake worker that stays running for as long as the test process lives, then exits.
 * A fixed timer is a race: under full-suite load a multi-host test can outlast it, the fake prunes
 * the dead worker's pane, and capacity checks see one pane fewer (#288).
 */
export const LIVE_WORKER_ARGV = [process.execPath, "-e", `setInterval(()=>{try{process.kill(${process.pid},0)}catch{process.exit(0)}},200)`];

function lock<T>(path: string, fn: () => T): T {
  const wait = new Int32Array(new SharedArrayBuffer(4));
  while (true) { try { mkdirSync(path); break; } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; Atomics.wait(wait, 0, 0, 10); } }
  try { return fn(); } finally { rmSync(path, { recursive: true, force: true }); }
}

export function fakeCmux(dir: string, opts: { retainDeadTabs?: boolean; agentEventDelayMs?: number; agentEventGate?: string } = {}): {
  bin: string; state(): FakeCmuxState; closePane(id: string): void; freeze(): void;
} {
  mkdirSync(dir, { recursive: true });
  const bin = join(dir, "cmux"), statePath = join(dir, "state.json"), lockPath = join(dir, "state.lock");
  if (!existsSync(statePath)) writeFileSync(statePath, JSON.stringify({ frozen: false, nextId: 1, retainDeadTabs: opts.retainDeadTabs ?? false, workspaces: [], replay: {}, screenReplay: {}, screens: [], panes: {}, procs: {}, agents: {}, agentHistory: {}, notifications: [] }));
  const script = `#!/usr/bin/env node
const fs=require('fs'), cp=require('child_process');
const statePath=${JSON.stringify(statePath)}, lockPath=${JSON.stringify(lockPath)}, calls=${JSON.stringify(statePath + ".calls")}, agentEventDelayMs=${JSON.stringify(opts.agentEventDelayMs ?? 0)}, agentEventGate=${JSON.stringify(opts.agentEventGate ?? "")};
function locked(fn){const a=new Int32Array(new SharedArrayBuffer(4));while(true){try{fs.mkdirSync(lockPath);break}catch(e){if(e.code!=='EEXIST')throw e;Atomics.wait(a,0,0,10)}}try{const s=JSON.parse(fs.readFileSync(statePath,'utf8'));const r=fn(s);fs.writeFileSync(statePath,JSON.stringify(s));return r}finally{fs.rmSync(lockPath,{recursive:true,force:true})}}
function alive(pid){if(!(pid>0))return false;try{return fs.readFileSync('/proc/'+pid+'/stat','utf8').split(')').pop().trim().split(' ')[0]!=='Z'}catch{return false}}
function remove(s,term,force=false){const proc=s.procs[term];if(!proc)return;const pane=s.panes[proc.pane];if(force&&proc.pid>0)try{process.kill(proc.pid,'SIGHUP')}catch{};if(!force&&s.retainDeadTabs){proc.dead=true;const tab=pane?.tabs.find(t=>t.terminal===term);if(tab)tab.dead=true;return}delete s.procs[term];if(pane){pane.tabs=pane.tabs.filter(t=>t.terminal!==term);pane.active_tab=pane.tabs.at(-1)?.id||null}}
function prune(s){for(const [term,p] of Object.entries(s.procs))if(p.pid>0&&!alive(p.pid))remove(s,term);for(const [id,p] of Object.entries(s.panes))if(!p.tabs.length){delete s.panes[id];const sc=s.screens.find(x=>x.id===p._screen);if(sc)sc.panes=sc.panes.filter(x=>x!==id)}s.screens=s.screens.filter(sc=>sc.panes.length)}
const all=process.argv.slice(2), socket=all.includes('--socket')?all[all.indexOf('--socket')+1]:undefined, json=all.includes('--json');const args=json?all.slice(all.indexOf('--json')+1):all;
const get=(k)=>{const i=args.indexOf(k);return i<0?undefined:args[i+1]};
if(args[0]==='agent'&&args[1]==='hook'&&args[2]==='emit')fs.readFileSync(0);
function error(code,message,exit){return {error:{code,details:{},message,retryable:exit===3},exit}}
const gone=(kind,id)=>error('selector.not_found','no '+kind+' matches "'+id+'"',1);
const usage=()=>error('usage.invalid','invalid invocation',2);
const mutation=(value,replayed=false)=>({generation:1,replayed,revision:'1',value});
function id(s,prefix){return prefix+'_'+(s.nextId++).toString(16)}
function recordAgent(s,terminal,state){const history=s.agentHistory[terminal]||(s.agentHistory[terminal]=[]);if(history.at(-1)!==state)history.push(state)}
function addTab(s,pane,cwd,name,command){const tab=id(s,'tab'),term=id(s,'term');let pid=0;try{if(command.length){const child=cp.spawn(command[0],command.slice(1),{cwd,stdio:'ignore',detached:true});pid=child.pid||0;child.unref()}}catch{};s.procs[term]={pid,pane,tab,cwd,name,command:command.join(' '),dead:false};s.panes[pane].tabs.push({id:tab,terminal:term,name,dead:false});s.panes[pane].active_tab=tab;return {tab_id:tab,terminal_id:term}}
function addPane(s,screen,cwd){const pane=id(s,'pane');s.panes[pane]={id:pane,_screen:screen,active_tab:null,tabs:[]};s.screens.find(x=>x.id===screen).panes.push(pane);return {pane_id:pane,...addTab(s,pane,cwd,'shell',['sleep','3600'])}}
function layout(s,sc){const leaves=sc.panes.map(p=>({kind:'leaf',pane_id:p,tab_ids:s.panes[p].tabs.map(t=>t.id),active_tab_id:s.panes[p].active_tab}));return {root:leaves.length===1?leaves[0]:{kind:'split',children:leaves}}}
function value(s){const [scope,selector,action,...rest]=args;const cwd=get('--cwd')||process.cwd();
 if(scope==='workspace'&&selector==='create'){const key=get('--correlation-key');if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(key||''))return usage();if(s.replay[key])return mutation(s.replay[key],true);const ws=id(s,'ws');s.workspaces.push({id:ws,key,name:get('--name')||''});let result;if(args.includes('--empty'))result={kind:'workspace',workspace_id:ws};else{const screen=id(s,'screen');s.screens.push({id:screen,workspace:ws,name:null,panes:[]});const p=addPane(s,screen,process.env.HOME||process.cwd());result={workspace_id:ws,screen_id:screen,...p,kind:'terminal'}}s.replay[key]=result;return mutation(result)}
 if(scope==='workspace'&&selector==='list')return s.workspaces.map((w,i)=>({id:w.id,name:w.name,index:i,focused:false,session_id:'session_1'}));
 const ws=s.workspaces.find(x=>x.id===selector);
 if(scope==='workspace'&&action==='close'){if(!ws)return gone('workspace',selector);for(const sc of s.screens.filter(x=>x.workspace===selector))for(const pane of sc.panes)for(const t of s.panes[pane]?.tabs||[])remove(s,t.terminal,true);s.screens=s.screens.filter(x=>x.workspace!==selector);s.workspaces=s.workspaces.filter(x=>x.id!==selector);prune(s);return mutation({})}
 if(scope==='workspace'&&action==='screen'&&rest[0]==='list'){if(!ws)return gone('workspace',selector);return s.screens.filter(x=>x.workspace===selector).map((sc,i)=>({id:sc.id,name:sc.name,workspace_id:selector,index:i,focused:false,layout:layout(s,sc)}))}
 if(scope==='workspace'&&action==='screen'&&rest[0]==='create'){if(!ws)return gone('workspace',selector);const key=get('--correlation-key');if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(key||''))return usage();const replayKey=selector+':'+key;if(s.screenReplay[replayKey])return mutation(s.screenReplay[replayKey],true);const screen=id(s,'screen');s.screens.push({id:screen,workspace:selector,name:get('--name')||'',panes:[]});const p=addPane(s,screen,process.env.HOME||process.cwd());const result={workspace_id:selector,screen_id:screen,...p};s.screenReplay[replayKey]=result;return mutation(result)}
 if(scope==='pane'&&action==='run'){const p=s.panes[selector];if(!p)return gone('pane',selector);const sc=s.screens.find(x=>x.id===p._screen);const command=args.slice(args.indexOf('--')+1);if(!get('--cwd')||!args.includes('--')||!command.length)return usage();return mutation({workspace_id:sc.workspace,screen_id:sc.id,pane_id:selector,...addTab(s,selector,cwd,get('--name')||'',command)})}
 if(scope==='pane'&&action==='split'){const p=s.panes[selector];if(!p)return gone('pane',selector);if(!args.includes('--right')||!get('--cwd'))return usage();const sc=s.screens.find(x=>x.id===p._screen);return mutation({workspace_id:sc.workspace,screen_id:sc.id,...addPane(s,sc.id,cwd)})}
 if(scope==='tab'&&selector==='list')return Object.values(s.panes).flatMap(p=>p.tabs.map((t,i)=>({id:t.id,pane_id:p.id,name:t.name,index:i,focused:t.id===p.active_tab,content_kind:'terminal',content_id:t.terminal})));
 if(scope==='tab'&&action==='rename'){for(const p of Object.values(s.panes)){const t=p.tabs.find(x=>x.id===selector);if(t){t.name=get('--name')||'';s.procs[t.terminal].name=t.name;return mutation({})}}return gone('tab',selector)}
 if(scope==='terminal'&&action==='show'){const p=s.procs[selector];if(!p)return gone('terminal',selector);return {id:selector,tab_id:p.tab,tab_ids:[p.tab],cwd:p.cwd,lifecycle:p.dead?'exited':'running',running:!p.dead,title:p.name,cols:80,rows:24}}
 if(scope==='terminal'&&action==='close'){if(!s.procs[selector])return gone('terminal',selector);remove(s,selector,true);prune(s);return mutation({})}
 if(scope==='agent'&&selector==='report'){const terminal=get('--terminal'),state=get('--state'),source=get('--source');if(!['working','blocked','idle','done','unknown'].includes(state||''))return {error:{code:'usage.invalid',details:{},message:'--state must be one of working, blocked, idle, done, unknown',retryable:false},exit:1};if(!['hook','socket'].includes(source||''))return {error:{code:'usage.invalid',details:{},message:'--source must be one of hook, socket',retryable:false},exit:1};if(!s.procs[terminal||''])return gone('terminal',terminal||'');if(s.agents[terminal]?.source==='hook'&&source==='socket')return mutation({});s.agents[terminal]={id:'agent_'+terminal,terminal_id:terminal,state,source,updated_at_ms:Date.now()};recordAgent(s,terminal,state);return mutation({})}
 if(scope==='agent'&&selector==='hook'&&action==='emit'){const terminal=get('--terminal'),source=get('--source'),event=get('--event');if(!['claude','codex','opencode'].includes(source||'')||!event)return usage();if(!s.procs[terminal||''])return gone('terminal',terminal||'');const old=s.agents[terminal];if(old?.source==='hook'&&old.extra?.agent!==source)return mutation({});if(['SessionEnd','session.deleted','session.end'].includes(event)){delete s.agents[terminal];if(old)recordAgent(s,terminal,'deleted');return mutation({})}let state;if(['SessionStart','Stop'].includes(event))state='idle';else if(event==='session.created')state=old?.state||'idle';else if(event==='session.idle')state='idle';else if(['UserPromptSubmit','user_prompt_submit'].includes(event)||source==='claude'&&['PreToolUse','Notification'].includes(event))state='working';else if(['PermissionRequest','permission.asked','question.asked','session.error'].includes(event))state='blocked';else if(old)state=old.state;else if(['SubagentStart','SubagentStop'].includes(event))state='idle';else return mutation({});s.agents[terminal]={id:'agent_'+terminal,terminal_id:terminal,state,source:'hook',extra:{agent:old?.extra?.agent||source},updated_at_ms:Date.now()};recordAgent(s,terminal,state);return mutation({})}
 if(scope==='agent'&&selector==='list')return Object.values(s.agents).map(a=>({id:a.id,terminal_id:a.terminal_id,state:a.state,source:a.source,...(a.extra?{extra:a.extra}:{}),updated_at_ms:a.updated_at_ms}));
 if(scope==='notification'&&selector==='create'){const title=get('--title'),body=get('--body'),level=get('--level')||'info';if(title===undefined||body===undefined||!['info','warning','error'].includes(level))return usage();const notice={id:id(s,'notification'),title,body,level,created_at_ms:Date.now()};s.notifications.push(notice);return mutation(notice)}
 if(scope==='notification'&&selector==='list')return s.notifications;
 return usage()}
try{if(args[0]==='agent'&&args[1]==='hook'&&args[2]==='emit'){if(agentEventDelayMs)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,agentEventDelayMs);while(agentEventGate&&!fs.existsSync(agentEventGate))Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20)}const result=locked(s=>{prune(s);fs.appendFileSync(calls,JSON.stringify({argv:all,env:process.env})+'\\n');if(args[0]==='server'&&args[1]==='ensure'){if(socket||args.includes('--socket'))return error('server.unavailable','the detached session owner did not become ready',3);const session=get('--session');if(!session||json)return usage();const uid=typeof process.getuid==='function'?process.getuid():0;const target=(process.env.XDG_RUNTIME_DIR||'/tmp')+'/cmux-tui-'+uid+'/'+session+'.sock';fs.mkdirSync(require('path').dirname(target),{recursive:true});fs.writeFileSync(target,'');s.frozen=false;return mutation({})}if(!socket||!json)return usage();if(s.frozen||!fs.existsSync(socket))return error('server.unavailable','cannot connect to session socket '+socket,3);return value(s)});if(result.error){process.stderr.write(JSON.stringify(result.error)+'\\n');process.exitCode=result.exit}else process.stdout.write(JSON.stringify(result)+'\\n')}catch(e){process.stderr.write(JSON.stringify({code:'internal.error',details:{},message:String(e),retryable:false})+'\\n');process.exitCode=1}
`;
  writeFileSync(bin, script); chmodSync(bin, 0o755);
  const state = () => lock(lockPath, () => JSON.parse(readFileSync(statePath, "utf8")) as FakeCmuxState);
  return { bin, state,
    closePane: (paneId) => lock(lockPath, () => {
      const s = JSON.parse(readFileSync(statePath, "utf8")) as FakeCmuxState;
      const pane = s.panes[paneId]; if (pane) {
        for (const tab of pane.tabs) { const proc = s.procs[tab.terminal]; if (proc?.pid) try { process.kill(proc.pid, "SIGHUP"); } catch { /* gone */ } delete s.procs[tab.terminal]; }
        delete s.panes[paneId]; const screen = s.screens.find((x) => x.id === pane._screen); if (screen) screen.panes = screen.panes.filter((x) => x !== paneId);
        s.screens = s.screens.filter((x) => x.panes.length);
      } writeFileSync(statePath, JSON.stringify(s));
    }),
    freeze: () => lock(lockPath, () => { const s = JSON.parse(readFileSync(statePath, "utf8")) as FakeCmuxState; s.frozen = true; writeFileSync(statePath, JSON.stringify(s)); }),
  };
}
