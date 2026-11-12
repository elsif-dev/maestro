import { spawn } from "node:child_process";
import { mkdirSync, renameSync, writeFileSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import type { LoadObservation } from "../lease/load-verdict.ts";

export type ProcessIdentity = { pid: number; start: string };
export type TreeNode = { identity: ProcessIdentity; ppid: number; utime: number; stime: number; cutime: number; cstime: number; rssBytes: number };
export type TreeSnapshot = { nodes: TreeNode[] };
export type TreeReader = { read(root: ProcessIdentity, previouslySeen?: ProcessIdentity[]): TreeSnapshot | { error: string }; identity?(pid: number): ProcessIdentity | null };
export type SampleArtifact = { version: 1; command: string; wallMs: number; cpuMs?: number; cpuRatio?: number; peakRssBytes?: number; complete: boolean; exitCode?: number; exitSignal?: string; method?: string; [key: string]: unknown };
type Clock = { now(): number; sleep(ms: number): Promise<void> };

export async function sampleCommand(input: { command: string; cwd: string; env: Record<string, string>; root?: ProcessIdentity; reader: TreeReader; clock: Clock; intervalMs?: number; loadTrail?: { probe: { load1(): number | null }; threshold: number; epochNow: () => number; onObservation: (observation: LoadObservation) => void } }): Promise<SampleArtifact> {
  let lastLoadAt = Number.NEGATIVE_INFINITY;
  const recordLoad = () => {
    const loadTrail = input.loadTrail;
    if (!loadTrail) return;
    let value: number | null = null;
    let valid = false;
    try { value = loadTrail.probe.load1(); valid = typeof value === "number" && Number.isFinite(value) && value >= 0 && Number.isFinite(loadTrail.threshold) && loadTrail.threshold > 0; }
    catch { /* A failed probe is still an observation. */ }
    const at = loadTrail.epochNow();
    lastLoadAt = at;
    loadTrail.onObservation(valid ? { at, valid: true, load1: value!, threshold: loadTrail.threshold } : { at, valid: false });
  };
  recordLoad();
  const start = input.clock.now();
  let root = input.root;
  let complete = true;
  let peakRssBytes = 0;
  let cpuMs = 0;
  const live = new Map<string, TreeNode>();
  const provisional = new Map<string, { cpu: number; ancestors: Set<string> }>();
  const read = () => {
    if (!root) { complete = false; return; }
    let snapshot: ReturnType<TreeReader["read"]>;
    try { snapshot = input.reader.read(root, [...live.values()].map((node) => node.identity)); }
    catch { complete = false; return; }
    if ("error" in snapshot) { complete = false; return; }
    let rss = 0;
    const nextLive = new Map<string, TreeNode>();
    for (const node of snapshot.nodes) {
      if (![node.utime,node.stime,node.cutime,node.cstime,node.rssBytes].every(Number.isFinite) || node.rssBytes < 0) { complete = false; continue; }
      rss += node.rssBytes;
      nextLive.set(identityKey(node.identity), node);
    }
    for (const [key, prior] of live) {
      if (nextLive.has(key)) continue;
      provisional.set(key, { cpu: inclusiveCpu(prior), ancestors: ancestorsOf(prior, live) });
    }
    for (const [key, node] of nextLive) {
      const prior = live.get(key);
      if (prior && (node.utime < prior.utime || node.stime < prior.stime || node.cutime < prior.cutime || node.cstime < prior.cstime)) complete = false;
      const childDelta = prior ? node.cutime + node.cstime - prior.cutime - prior.cstime : 0;
      if (childDelta <= 0) continue;
      let remaining = childDelta;
      for (const [deadKey, value] of provisional) {
        if (remaining <= 0) break;
        if (!value.ancestors.has(key)) continue;
        const covered = Math.min(value.cpu, remaining);
        value.cpu -= covered;
        remaining -= covered;
        if (value.cpu <= 0) provisional.delete(deadKey);
      }
    }
    live.clear();
    for (const [key, node] of nextLive) live.set(key, node);
    const total = [...live.values()].reduce((sum, node) => sum + inclusiveCpu(node), 0) + [...provisional.values()].reduce((sum, item) => sum + item.cpu, 0);
    if (!Number.isFinite(total) || total < 0) complete = false;
    else cpuMs = total;
    peakRssBytes = Math.max(peakRssBytes, rss);
  };
  const child = spawn("sh", ["-c", input.command], { cwd: input.cwd, env: cleanSampleEnv(input.env), stdio: ["ignore", "inherit", "inherit"] });
  if (!child.pid) throw new Error("failed to spawn command");
  try { root = root ?? input.reader.identity?.(child.pid) ?? undefined; }
  catch { root = undefined; }
  if (!root) complete = false;
  read();
  let closed = false;
  let childExited = false;
  const exitSignal = new Promise<void>((resolve) => child.once("close", () => { childExited = true; resolve(); }));
  const polling = (async () => {
    while (!closed) {
      await Promise.race([input.clock.sleep(input.intervalMs ?? 250), exitSignal]);
      if (closed || childExited) break;
      read();
      if (input.loadTrail && input.loadTrail.epochNow() - lastLoadAt >= 1_000) recordLoad();
    }
  })();
  const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  }).finally(() => { closed = true; });
  await polling;
  read();
  recordLoad();
  const wallMs = Math.max(1, input.clock.now() - start);
  if (!Number.isFinite(cpuMs) || cpuMs < 0) complete = false;
  return { version: 1, command: input.command, wallMs, ...(complete ? { cpuMs, cpuRatio: cpuMs / wallMs, peakRssBytes } : {}), complete, exitCode: result.code ?? undefined, exitSignal: result.signal ?? undefined };
}

const identityKey = (identity: ProcessIdentity) => `${identity.pid}:${identity.start}`;
const inclusiveCpu = (node: TreeNode) => node.utime + node.stime + node.cutime + node.cstime;
function ancestorsOf(node: TreeNode, nodes: Map<string, TreeNode>): Set<string> {
  const ancestors = new Set<string>();
  let parentPid = node.ppid;
  while (parentPid > 0) {
    const parent = [...nodes.values()].find((candidate) => candidate.identity.pid === parentPid);
    if (!parent) break;
    const key = identityKey(parent.identity);
    if (ancestors.has(key)) break;
    ancestors.add(key);
    parentPid = parent.ppid;
  }
  return ancestors;
}

export function cleanSampleEnv(env: Record<string, string>): Record<string, string> {
  const result = { ...env };
  for (const name of ["MAESTRO_RUN_TOKEN", "MAESTRO_LEASE_ID", "MAESTRO_LEASE_PROOF", "MAESTRO_LEASE_NODE", "MAESTRO_LEASE_MAIN", ...["NODE","MAIN","RUN","ATTEMPT","CHECKOUT"].map((x) => `MAESTRO_SAMPLE_${x}`)]) delete result[name];
  return result;
}

export async function writeSampleArtifact(path: string, artifact: SampleArtifact, hooks: { beforeRename?: () => void } = {}): Promise<void> {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(artifact), { mode: 0o600 });
    hooks.beforeRename?.();
    renameSync(tmp, path);
  } catch (error) { try { unlinkSync(tmp); } catch {} throw error; }
}
