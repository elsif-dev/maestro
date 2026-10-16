import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type FakeTab = { surface: number; name: string; kind: "pty"; dead: boolean };
export type FakePane = { id: number; _screen: number; active_tab: number; tabs: FakeTab[] };
export type FakeScreen = { id: number; workspace: number; name: string | null };

export type FakeCmuxState = {
  frozen: boolean;
  nextId: number;
  retainDeadTabs: boolean;
  workspaces: Array<{ id: number; key: string; name: string }>;
  screens: FakeScreen[];
  panes: Record<string, FakePane>;
  /** Process bookkeeping per surface id, kept for a retained dead tab's stale process-info answer. */
  procs: Record<string, { pid: number; pane: number; cwd: string; name: string; command: string }>;
  tombstones: string[];
};

function lock<T>(lockPath: string, fn: () => T): T {
  const wait = new Int32Array(new SharedArrayBuffer(4));
  while (true) {
    try { mkdirSync(lockPath); break; } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      Atomics.wait(wait, 0, 0, 10);
    }
  }
  try { return fn(); } finally { rmSync(lockPath, { recursive: true, force: true }); }
}

const initial = (retainDeadTabs: boolean): FakeCmuxState => ({
  frozen: false, nextId: 1, retainDeadTabs, workspaces: [], screens: [], panes: {}, procs: {}, tombstones: [],
});

export function fakeCmux(
  dir: string,
  opts: { retainDeadTabs?: boolean } = {},
): { bin: string; state(): FakeCmuxState; closePane(id: number): void; freeze(): void } {
  mkdirSync(dir, { recursive: true });
  const bin = join(dir, "cmux");
  const statePath = join(dir, "state.json");
  const lockPath = join(dir, "state.lock");
  if (!existsSync(statePath)) writeFileSync(statePath, JSON.stringify(initial(opts.retainDeadTabs ?? false)));
  const script = `#!/usr/bin/env node
const fs=require('fs'), cp=require('child_process');
const statePath=${JSON.stringify(statePath)}, lockPath=${JSON.stringify(lockPath)}, calls=${JSON.stringify(statePath + ".calls")};
function locked(fn){const a=new Int32Array(new SharedArrayBuffer(4));while(true){try{fs.mkdirSync(lockPath);break}catch(e){if(e.code!=='EEXIST')throw e;Atomics.wait(a,0,0,10)}}try{const s=JSON.parse(fs.readFileSync(statePath,'utf8'));s.procs??={};const r=fn(s);fs.writeFileSync(statePath,JSON.stringify(s));return r}finally{fs.rmSync(lockPath,{recursive:true,force:true})}}
function isAlive(pid){if(!(pid>0))return false;try{const stat=fs.readFileSync('/proc/'+pid+'/stat','utf8').split(')').pop().trim().split(' ');return stat[0]!=='Z'}catch{return false}}
function pruneEmptyPanes(s){
  for(const pid of Object.keys(s.panes))if(s.panes[pid].tabs.length===0)delete s.panes[pid];
  const liveScreens=new Set(Object.values(s.panes).map(p=>p._screen));
  s.screens=s.screens.filter(sc=>liveScreens.has(sc.id));
}
/** Removes a dead process's tab, or marks it dead:true when retainDeadTabs mimics an attached client. */
function retire(s,surface){
  const proc=s.procs[surface];
  if(!proc)return;
  const pane=s.panes[proc.pane];
  const tab=pane&&pane.tabs.find(t=>t.surface===Number(surface));
  if(s.retainDeadTabs){
    if(tab)tab.dead=true;
    return;
  }
  delete s.procs[surface];
  if(!pane)return;
  pane.tabs=pane.tabs.filter(t=>t.surface!==Number(surface));
  if(pane.tabs.length>0)pane.active_tab=pane.tabs.length-1;
}
function prune(s){
  for(const surface of Object.keys(s.procs)){
    const proc=s.procs[surface];
    if(proc.pid>0&&!isAlive(proc.pid))retire(s,surface);
  }
  pruneEmptyPanes(s);
}
const all=process.argv.slice(2);let socket;for(let i=0;i<all.length;i++)if(all[i]==='--socket')socket=all[i+1];
if(all.includes('--headless')){
  const sessionIdx=all.indexOf('--session');
  const session=sessionIdx<0?'default':all[sessionIdx+1];
  const uid=typeof process.getuid==='function'?process.getuid():0;
  const runtimeDir=(process.env.XDG_RUNTIME_DIR||'/tmp')+'/cmux-tui-'+uid;
  fs.mkdirSync(runtimeDir,{recursive:true});
  fs.appendFileSync(calls,JSON.stringify({argv:all,env:process.env})+'\\n');
  fs.writeFileSync(runtimeDir+'/'+session+'.sock','');
  process.exit(0);
}
let verbIndex=all.findIndex(x=>['ping','identify','list-workspaces','run','apply-layout','split','close-surface','close-workspace','process-info','rename-surface','notify'].includes(x));
const argv=all.slice(0,verbIndex<0?all.length:verbIndex+1).concat(verbIndex<0?[]:all.slice(verbIndex+1));
const verb=verbIndex<0?'':all[verbIndex], args=verbIndex<0?[]:all.slice(verbIndex+1);
const get=(k)=>{const i=args.indexOf(k);return i<0?undefined:args[i+1]};
function output(v){process.stdout.write(JSON.stringify(v)+'\\n')}
function err(msg,code=1){process.stderr.write(msg+'\\n');process.exitCode=code}
try{
  const answer=locked(s=>{
  prune(s);
  fs.appendFileSync(calls,JSON.stringify({argv,env:process.env})+'\\n');
  if(s.frozen||!socket||!fs.existsSync(socket))return {error:'transport',code:3};
  const id=()=>s.nextId++;
  const addPane=(screen)=>{const pane=id();s.panes[pane]={id:pane,_screen:screen,active_tab:-1,tabs:[]};return pane};
  const addTab=(pane,cwd,name,command)=>{
    const surface=id(),cmdArgs=command||[];let pid=0,child;
    try{if(cmdArgs.length){child=cp.spawn(cmdArgs[0],cmdArgs.slice(1),{cwd,stdio:'ignore',detached:true});pid=child.pid||0;child.unref()}}catch{}
    s.procs[surface]={pid,pane,cwd,name:name||'',command:cmdArgs.join(' ')};
    const p=s.panes[pane];
    p.tabs.push({surface,name:name||'',kind:'pty',dead:false});
    p.active_tab=p.tabs.length-1;
    if(child)child.once('exit',()=>locked(st=>{retire(st,String(surface));pruneEmptyPanes(st)}));
    return {surface,pid};
  };
  if(verb==='ping')return {value:{}};
  if(verb==='identify')return {value:{protocol:9,version:'0.1.0'}};
  if(verb==='list-workspaces')return {value:{workspaces:s.workspaces.map(w=>({id:w.id,key:w.key,name:w.name,screens:s.screens.filter(x=>x.workspace===w.id).map(sc=>({id:sc.id,name:sc.name,panes:Object.values(s.panes).filter(p=>p._screen===sc.id).map(p=>({id:p.id,active_tab:p.active_tab,tabs:p.tabs}))}))}))}};
  if(verb==='run'){
   const command=args.slice(args.indexOf('--')+1);
   if(args.includes('--new-workspace')){
     const key=get('--key');
     if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(key||''))return {error:'invalid workspace key',code:1};
     if(s.tombstones.includes(key))return {error:'tombstoned workspace key cannot be reused',code:1};
     if(s.workspaces.some(w=>w.key===key))return {error:'workspace key already exists: '+key,code:1};
     const workspace=s.nextId++;s.workspaces.push({id:workspace,key,name:get('--name')||''});
     const screen=id();s.screens.push({id:screen,workspace,name:null});
     const pane=addPane(screen);const t=addTab(pane,get('--cwd')||process.cwd(),get('--name')||'',command);
     return {value:{pane,surface:t.surface,pid:t.pid,workspace,screen}};
   }
   const pane=Number(get('--pane'));const existing=s.panes[pane];
   if(!existing)return {error:'unknown surface '+(get('--pane')||''),code:1};
   const t=addTab(pane,get('--cwd')||process.cwd(),get('--name')||'',command);
   return {value:{pane,surface:t.surface,pid:t.pid}};
  }
  if(verb==='apply-layout'){
    const workspace=Number(get('--workspace')),screen=id();s.screens.push({id:screen,workspace,name:get('--name')||null});
    let layout={};try{layout=JSON.parse(get('--layout')||'{}')}catch{}
    const leaves=[];const walk=x=>{if(x?.type==='leaf')leaves.push(x);else{walk(x?.a);walk(x?.b)}};walk(layout);
    const panes=leaves.map(l=>{const pane=addPane(screen);const t=addTab(pane,l.cwd||process.cwd(),'',l.command||[]);return {pane,surface:t.surface}});
    return {value:{panes,screen}};
  }
  if(verb==='split'){
    const old=s.panes[Number(get('--pane'))];if(!old)return {error:'unknown surface '+(get('--pane')||''),code:1};
    const pane=addPane(old._screen);const t=addTab(pane,process.env.HOME||process.cwd(),'shell',['sleep','3600']);
    return {value:{surface:t.surface}};
  }
  if(verb==='process-info'){
    const proc=s.procs[get('--surface')];
    return proc?{value:{command:proc.command,cwd:proc.cwd,pid:proc.pid}}:{error:'unknown surface '+(get('--surface')||''),code:1};
  }
  if(verb==='close-surface'){
    const surface=get('--surface'),proc=s.procs[surface];
    if(!proc)return {error:'unknown surface '+(surface||''),code:1};
    try{if(proc.pid>0)process.kill(proc.pid,'SIGHUP')}catch{}
    retire(s,surface);
    pruneEmptyPanes(s);
    return {value:{}};
  }
  if(verb==='close-workspace'){
    const workspace=Number(get('--workspace'));if(!s.workspaces.some(x=>x.id===workspace))return {error:'unknown workspace '+(get('--workspace')||''),code:1};
    const screenIds=s.screens.filter(x=>x.workspace===workspace).map(x=>x.id);
    for(const p of Object.values(s.panes))if(screenIds.includes(p._screen)){for(const t of p.tabs){const proc=s.procs[t.surface];if(proc){try{if(proc.pid>0)process.kill(proc.pid,'SIGHUP')}catch{}delete s.procs[t.surface]}}delete s.panes[p.id]}
    s.screens=s.screens.filter(x=>x.workspace!==workspace);
    const ws=s.workspaces.find(x=>x.id===workspace);if(ws)s.tombstones.push(ws.key);
    s.workspaces=s.workspaces.filter(x=>x.id!==workspace);
    return {value:{}};
  }
  if(verb==='rename-surface'){
    const proc=s.procs[get('--surface')];if(!proc)return {error:'unknown surface '+(get('--surface')||''),code:1};
    proc.name=get('--name')||'';
    const pane=s.panes[proc.pane];const tab=pane&&pane.tabs.find(t=>t.surface===Number(get('--surface')));if(tab)tab.name=proc.name;
    return {value:{}};
  }
  if(verb==='notify')return {value:{notification:id()}};
  return {error:'unknown command',code:2};
 });
 if(answer.error){err(answer.error,answer.code);process.exit(answer.code)}output(answer.value);
}catch(e){err(String(e),1)}
`;
  writeFileSync(bin, script);
  chmodSync(bin, 0o755);
  const isAlive = (pid: number): boolean => {
    if (pid <= 0) return false;
    try { return readFileSync(`/proc/${pid}/stat`, "utf8").split(")").pop()!.trim().split(" ")[0] !== "Z"; }
    catch { return false; }
  };
  const retireInPlace = (s: FakeCmuxState, surface: string): void => {
    const proc = s.procs[surface];
    if (!proc) return;
    const pane = s.panes[proc.pane];
    const tab = pane?.tabs.find((t) => t.surface === Number(surface));
    if (s.retainDeadTabs) {
      if (tab) tab.dead = true;
      return;
    }
    delete s.procs[surface];
    if (!pane) return;
    pane.tabs = pane.tabs.filter((t) => t.surface !== Number(surface));
    if (pane.tabs.length > 0) pane.active_tab = pane.tabs.length - 1;
  };
  const pruneEmptyPanes = (s: FakeCmuxState): void => {
    for (const id of Object.keys(s.panes)) if (s.panes[id]!.tabs.length === 0) delete s.panes[id];
    const liveScreens = new Set(Object.values(s.panes).map((p) => p._screen));
    s.screens = s.screens.filter((screen) => liveScreens.has(screen.id));
  };
  return {
    bin,
    state: () => lock(lockPath, () => {
      const s = JSON.parse(readFileSync(statePath, "utf8")) as FakeCmuxState;
      for (const surface of Object.keys(s.procs)) {
        const proc = s.procs[surface]!;
        if (proc.pid > 0 && !isAlive(proc.pid)) retireInPlace(s, surface);
      }
      pruneEmptyPanes(s);
      writeFileSync(statePath, JSON.stringify(s));
      return s;
    }),
    // Real cmux only SIGHUPs the PTY child when a pane closes (its process group can survive); SIGTERM is reserved for an explicit stop.
    closePane: (id) => lock(lockPath, () => {
      const s = JSON.parse(readFileSync(statePath, "utf8")) as FakeCmuxState;
      const pane = s.panes[id];
      if (pane) {
        for (const tab of pane.tabs) {
          const proc = s.procs[tab.surface];
          if (proc) {
            try { if (proc.pid > 0) process.kill(proc.pid, "SIGHUP"); } catch { /* already gone */ }
            delete s.procs[tab.surface];
          }
        }
        delete s.panes[id];
      }
      pruneEmptyPanes(s);
      writeFileSync(statePath, JSON.stringify(s));
    }),
    freeze: () => lock(lockPath, () => {
      const s = JSON.parse(readFileSync(statePath, "utf8")) as FakeCmuxState;
      s.frozen = true;
      writeFileSync(statePath, JSON.stringify(s));
    }),
  };
}
