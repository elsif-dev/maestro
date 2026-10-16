import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type FakeCmuxState = {
  frozen: boolean;
  nextId: number;
  workspaces: Array<{ id: string; key: string; name: string }>;
  screens: Array<{ id: string; workspace: string; name: string }>;
  panes: Record<string, { id: string; screen: string; surface: string; cwd: string; name: string; pid: number }>;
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

const initial = (): FakeCmuxState => ({ frozen: false, nextId: 1, workspaces: [], screens: [], panes: {}, tombstones: [] });

export function fakeCmux(dir: string): { bin: string; state(): FakeCmuxState; closePane(id: string): void; freeze(): void } {
  mkdirSync(dir, { recursive: true });
  const bin = join(dir, "cmux");
  const statePath = join(dir, "state.json");
  const lockPath = join(dir, "state.lock");
  if (!existsSync(statePath)) writeFileSync(statePath, JSON.stringify(initial()));
  const script = `#!/usr/bin/env node
const fs=require('fs'), cp=require('child_process');
const statePath=${JSON.stringify(statePath)}, lockPath=${JSON.stringify(lockPath)}, calls=${JSON.stringify(statePath + ".calls")};
function locked(fn){const a=new Int32Array(new SharedArrayBuffer(4));while(true){try{fs.mkdirSync(lockPath);break}catch(e){if(e.code!=='EEXIST')throw e;Atomics.wait(a,0,0,10)}}try{const s=JSON.parse(fs.readFileSync(statePath,'utf8'));const r=fn(s);fs.writeFileSync(statePath,JSON.stringify(s));return r}finally{fs.rmSync(lockPath,{recursive:true,force:true})}}
const all=process.argv.slice(2);let socket;for(let i=0;i<all.length;i++)if(all[i]==='--socket')socket=all[i+1];
let verbIndex=all.findIndex(x=>['ping','identify','list-workspaces','run','apply-layout','split','close-surface','close-workspace','process-info','rename-surface','notify'].includes(x));
const argv=all.slice(0,verbIndex<0?all.length:verbIndex+1).concat(verbIndex<0?[]:all.slice(verbIndex+1));
const verb=verbIndex<0?'':all[verbIndex], args=verbIndex<0?[]:all.slice(verbIndex+1);
const get=(k)=>{const i=args.indexOf(k);return i<0?undefined:args[i+1]};
function output(v){process.stdout.write(JSON.stringify(v)+'\\n')}
function err(msg,code=1){process.stderr.write(msg+'\\n');process.exitCode=code}
try{
 const answer=locked(s=>{
  fs.appendFileSync(calls,JSON.stringify({argv,env:process.env})+'\\n');
  if(s.frozen||!socket||!fs.existsSync(socket))return {error:'transport',code:3};
  const id=()=>String(s.nextId++);
  const addPane=(screen,cwd,name,command)=>{const pane=id(),surface=id();let pid=0;try{const child=cp.spawn(command[0],command.slice(1),{cwd,stdio:'ignore',detached:true});pid=child.pid||0;child.unref()}catch{}s.panes[pane]={id:pane,screen,surface,cwd,name,pid};return {pane,surface,pid}};
  if(verb==='ping')return {value:{}};
  if(verb==='identify')return {value:{protocol:9,version:'0.1.0'}};
  if(verb==='list-workspaces')return {value:{workspaces:s.workspaces.map(w=>({...w,screens:s.screens.filter(x=>x.workspace===w.id).map(sc=>({...sc,panes:Object.values(s.panes).filter(p=>p.screen===sc.id)}))}))}};
  if(verb==='run'){
   const command=args.slice(args.indexOf('--')+1);let workspace=get('--workspace'),screen=get('--screen'),pane=get('--pane');
   if(args.includes('--new-workspace')){const key=get('--key');if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(key||''))return {error:'invalid workspace key',code:1};if(s.tombstones.includes(key))return {error:'tombstoned workspace key cannot be reused',code:1};workspace=id();s.workspaces.push({id:workspace,key,name:get('--name')||''});screen=id();s.screens.push({id:screen,workspace,name:'main'});const p=addPane(screen,get('--cwd')||process.cwd(),get('--name')||'',command);return {value:{...p,workspace,screen}}}
   const p=addPane(screen||'1',get('--cwd')||process.cwd(),get('--name')||'',command);return {value:{pane:p.pane,surface:p.surface,pid:p.pid}};
  }
  if(verb==='apply-layout'){const workspace=get('--workspace'),screen=id();s.screens.push({id:screen,workspace,name:get('--name')||''});let layout={};try{layout=JSON.parse(get('--layout')||'{}')}catch{}const leaves=[];const walk=x=>{if(x?.type==='leaf')leaves.push(x);else{walk(x?.a);walk(x?.b)}};walk(layout);const panes=leaves.map(l=>{const p=addPane(screen,l.cwd||process.cwd(),'',l.command||[]);return {pane:p.pane,surface:p.surface}});return {value:{panes,screen}}}
  if(verb==='split'){const old=s.panes[get('--pane')];if(!old)return {error:'unknown surface '+(get('--pane')||''),code:1};const p=addPane(old.screen,process.env.HOME||process.cwd(),'shell',['true']);return {value:{surface:p.surface}}}
  if(verb==='process-info'){const p=Object.values(s.panes).find(x=>x.surface===get('--surface'));return p?{value:{command:'process',cwd:p.cwd,pid:p.pid}}:{error:'unknown surface '+(get('--surface')||''),code:1}}
  if(verb==='close-surface'){const p=Object.values(s.panes).find(x=>x.surface===get('--surface'));if(!p)return {error:'unknown surface '+(get('--surface')||''),code:1};delete s.panes[p.id];if(!Object.values(s.panes).some(x=>x.screen===p.screen))s.screens=s.screens.filter(x=>x.id!==p.screen);return {value:{}}}
  if(verb==='close-workspace'){const w=get('--workspace');if(!s.workspaces.some(x=>x.id===w))return {error:'unknown workspace '+(w||''),code:1};const screenIds=s.screens.filter(x=>x.workspace===w).map(x=>x.id);for(const p of Object.values(s.panes))if(screenIds.includes(p.screen))delete s.panes[p.id];s.screens=s.screens.filter(x=>x.workspace!==w);const ws=s.workspaces.find(x=>x.id===w);if(ws)s.tombstones.push(ws.key);s.workspaces=s.workspaces.filter(x=>x.id!==w);return {value:{}}}
  if(verb==='rename-surface'){const p=Object.values(s.panes).find(x=>x.surface===get('--surface'));if(!p)return {error:'unknown surface '+(get('--surface')||''),code:1};p.name=get('--name')||'';return {value:{}}}
  if(verb==='notify')return {value:{notification:id()}};
  return {error:'unknown command',code:2};
 });
 if(answer.error){err(answer.error,answer.code);process.exit(answer.code)}output(answer.value);
}catch(e){err(String(e),1)}
`;
  writeFileSync(bin, script);
  chmodSync(bin, 0o755);
  return {
    bin,
    state: () => lock(lockPath, () => JSON.parse(readFileSync(statePath, "utf8")) as FakeCmuxState),
    closePane: (id) => lock(lockPath, () => {
      const s = JSON.parse(readFileSync(statePath, "utf8")) as FakeCmuxState;
      const pane = s.panes[id];
      delete s.panes[id];
      if (pane && !Object.values(s.panes).some((p) => p.screen === pane.screen)) s.screens = s.screens.filter((screen) => screen.id !== pane.screen);
      writeFileSync(statePath, JSON.stringify(s));
    }),
    freeze: () => lock(lockPath, () => {
      const s = JSON.parse(readFileSync(statePath, "utf8")) as FakeCmuxState;
      s.frozen = true;
      writeFileSync(statePath, JSON.stringify(s));
    }),
  };
}
