import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type FakeCmuxState = {
  frozen: boolean;
  nextId: number;
  workspaces: Array<{ id: number; key: string; name: string }>;
  screens: Array<{ id: string; workspace: string; name: string }>;
  panes: Record<string, { id: string; screen: string; surface: string; cwd: string; name: string; pid: number }>;
  surfaces: Record<string, { id: string; pane: string; cwd: string; name: string; pid: number; command: string }>;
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

const initial = (): FakeCmuxState => ({ frozen: false, nextId: 1, workspaces: [], screens: [], panes: {}, surfaces: {}, tombstones: [] });

export function fakeCmux(dir: string): { bin: string; state(): FakeCmuxState; closePane(id: string): void; freeze(): void } {
  mkdirSync(dir, { recursive: true });
  const bin = join(dir, "cmux");
  const statePath = join(dir, "state.json");
  const lockPath = join(dir, "state.lock");
  if (!existsSync(statePath)) writeFileSync(statePath, JSON.stringify(initial()));
  const script = `#!/usr/bin/env node
const fs=require('fs'), cp=require('child_process');
const statePath=${JSON.stringify(statePath)}, lockPath=${JSON.stringify(lockPath)}, calls=${JSON.stringify(statePath + ".calls")};
function locked(fn){const a=new Int32Array(new SharedArrayBuffer(4));while(true){try{fs.mkdirSync(lockPath);break}catch(e){if(e.code!=='EEXIST')throw e;Atomics.wait(a,0,0,10)}}try{const s=JSON.parse(fs.readFileSync(statePath,'utf8'));s.surfaces??={};const r=fn(s);fs.writeFileSync(statePath,JSON.stringify(s));return r}finally{fs.rmSync(lockPath,{recursive:true,force:true})}}
function prune(s){for(const sf of Object.values(s.surfaces)){let alive=true;try{const stat=fs.readFileSync('/proc/'+sf.pid+'/stat','utf8').split(')').pop().trim().split(' ');if(stat[0]==='Z')alive=false}catch{alive=false}if(!alive){delete s.surfaces[sf.id];const p=s.panes[sf.pane];if(p&&!Object.values(s.surfaces).some(x=>x.pane===p.id)){delete s.panes[p.id];if(!Object.values(s.panes).some(x=>x.screen===p.screen))s.screens=s.screens.filter(x=>x.id!==p.screen)}}}}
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
  const id=()=>String(s.nextId++);
  const addPane=(screen,cwd,name)=>{const pane=id(),surface=id();s.panes[pane]={id:pane,screen,surface,cwd,name,pid:0};return {pane,surface}};
  const addSurface=(pane,cwd,name,command)=>{const surface=id(),args=command||[];let pid=0,child;try{if(args.length){child=cp.spawn(args[0],args.slice(1),{cwd,stdio:'ignore',detached:true});pid=child.pid||0;child.unref()}}catch{}s.surfaces[surface]={id:surface,pane,cwd,name,pid,command:args.join(' ')};if(child)child.once('exit',()=>locked(st=>{delete st.surfaces[surface];const p=st.panes[pane];if(p&&!Object.values(st.surfaces).some(x=>x.pane===pane)){delete st.panes[pane];if(!Object.values(st.panes).some(x=>x.screen===p.screen))st.screens=st.screens.filter(x=>x.id!==p.screen)}}));return {surface,pid}};
  if(verb==='ping')return {value:{}};
  if(verb==='identify')return {value:{protocol:9,version:'0.1.0'}};
  if(verb==='list-workspaces')return {value:{workspaces:s.workspaces.map(w=>({...w,screens:s.screens.filter(x=>x.workspace===String(w.id)).map(sc=>({...sc,panes:Object.values(s.panes).filter(p=>p.screen===sc.id)}))}))}};
  if(verb==='run'){
   const command=args.slice(args.indexOf('--')+1);let workspace=get('--workspace'),screen=get('--screen'),pane=get('--pane');
   if(args.includes('--new-workspace')){const key=get('--key');if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(key||''))return {error:'invalid workspace key',code:1};if(s.tombstones.includes(key))return {error:'tombstoned workspace key cannot be reused',code:1};if(s.workspaces.some(w=>w.key===key))return {error:'workspace key already exists: '+key,code:1};workspace=s.nextId++;s.workspaces.push({id:workspace,key,name:get('--name')||''});screen=id();s.screens.push({id:screen,workspace:String(workspace),name:'main'});const p=addPane(screen,get('--cwd')||process.cwd(),get('--name')||'');const surface=addSurface(p.pane,get('--cwd')||process.cwd(),get('--name')||'',command);s.panes[p.pane].surface=surface.surface;s.panes[p.pane].pid=surface.pid;return {value:{...p,surface:surface.surface,pid:surface.pid,workspace,screen}}}
   const existing=s.panes[pane];if(!existing)return {error:'unknown surface '+(pane||''),code:1};const surface=addSurface(pane,get('--cwd')||existing.cwd,get('--name')||'',command);return {value:{pane,surface:surface.surface,pid:surface.pid}};
  }
  if(verb==='apply-layout'){const workspace=get('--workspace'),screen=id();s.screens.push({id:screen,workspace,name:get('--name')||''});let layout={};try{layout=JSON.parse(get('--layout')||'{}')}catch{}const leaves=[];const walk=x=>{if(x?.type==='leaf')leaves.push(x);else{walk(x?.a);walk(x?.b)}};walk(layout);const panes=leaves.map(l=>{const p=addPane(screen,l.cwd||process.cwd(),'');const sf=addSurface(p.pane,l.cwd||process.cwd(),'',l.command||[]);s.panes[p.pane].surface=sf.surface;s.panes[p.pane].pid=sf.pid;return {pane:p.pane,surface:sf.surface}});return {value:{panes,screen}}}
  if(verb==='split'){const old=s.panes[get('--pane')];if(!old)return {error:'unknown surface '+(get('--pane')||''),code:1};const p=addPane(old.screen,process.env.HOME||process.cwd(),'shell');const sf=addSurface(p.pane,p.cwd,'shell',['sleep','3600']);s.panes[p.pane].surface=sf.surface;return {value:{surface:sf.surface}}}
  if(verb==='process-info'){const p=s.surfaces[get('--surface')];return p?{value:{command:p.command,cwd:p.cwd,pid:p.pid}}:{error:'unknown surface '+(get('--surface')||''),code:1}}
  if(verb==='close-surface'){const sf=s.surfaces[get('--surface')];if(!sf)return {error:'unknown surface '+(get('--surface')||''),code:1};try{if(sf.pid>0)process.kill(sf.pid,'SIGHUP')}catch{}delete s.surfaces[sf.id];const p=s.panes[sf.pane],remaining=Object.values(s.surfaces).find(x=>x.pane===sf.pane);if(p&&remaining){p.surface=remaining.id;p.pid=remaining.pid;p.cwd=remaining.cwd;p.name=remaining.name}else if(p){delete s.panes[p.id];if(!Object.values(s.panes).some(x=>x.screen===p.screen))s.screens=s.screens.filter(x=>x.id!==p.screen)}return {value:{}}}
  if(verb==='close-workspace'){const w=get('--workspace');if(!s.workspaces.some(x=>String(x.id)===w))return {error:'unknown workspace '+(w||''),code:1};const screenIds=s.screens.filter(x=>x.workspace===w).map(x=>x.id);for(const p of Object.values(s.panes))if(screenIds.includes(p.screen)){delete s.panes[p.id];for(const sf of Object.values(s.surfaces))if(sf.pane===p.id){try{if(sf.pid>0)process.kill(sf.pid,'SIGHUP')}catch{}delete s.surfaces[sf.id]}}s.screens=s.screens.filter(x=>x.workspace!==w);const ws=s.workspaces.find(x=>String(x.id)===w);if(ws)s.tombstones.push(ws.key);s.workspaces=s.workspaces.filter(x=>String(x.id)!==w);return {value:{}}}
  if(verb==='rename-surface'){const p=s.surfaces[get('--surface')];if(!p)return {error:'unknown surface '+(get('--surface')||''),code:1};p.name=get('--name')||'';return {value:{}}}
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
    state: () => lock(lockPath, () => {
      const s = JSON.parse(readFileSync(statePath, "utf8")) as FakeCmuxState;
      for (const surface of Object.values(s.surfaces ?? {})) {
        let alive = true;
        try { if (readFileSync(`/proc/${surface.pid}/stat`, "utf8").split(")").pop()!.trim().split(" ")[0] === "Z") alive = false; }
        catch { alive = false; }
        if (!alive) {
          delete s.surfaces[surface.id];
          const pane = s.panes[surface.pane];
          if (pane && !Object.values(s.surfaces).some((item) => item.pane === pane.id)) {
            delete s.panes[pane.id];
            if (!Object.values(s.panes).some((item) => item.screen === pane.screen)) s.screens = s.screens.filter((screen) => screen.id !== pane.screen);
          }
        }
      }
      writeFileSync(statePath, JSON.stringify(s));
      return s;
    }),
    // Real cmux only SIGHUPs the PTY child when a pane closes (its process group can survive); SIGTERM is reserved for an explicit stop.
    closePane: (id) => lock(lockPath, () => {
      const s = JSON.parse(readFileSync(statePath, "utf8")) as FakeCmuxState;
      const pane = s.panes[id];
      if (pane) for (const surface of Object.values(s.surfaces)) if (surface.pane === id) {
        try { if (surface.pid > 0) process.kill(surface.pid, "SIGHUP"); } catch {}
      }
      delete s.panes[id];
      if (pane) for (const surface of Object.values(s.surfaces)) if (surface.pane === id) delete s.surfaces[surface.id];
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
