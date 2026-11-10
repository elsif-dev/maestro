import { readFileSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import type { ProcessIdentity, TreeNode, TreeReader } from "./sample.ts";

export function createLinuxReader(options: { pageSize?: number; ticksPerSecond?: number; readText?: (path: string) => string; readDir?: (path: string) => string[] } = {}): TreeReader & { identity(pid: number): ProcessIdentity | null } {
  const readText = options.readText ?? ((path: string) => readFileSync(path, "utf8"));
  const readDir = options.readDir ?? readdirSync;
  let page = options.pageSize;
  let ticks = options.ticksPerSecond;
  const initialize = () => {
    if (page === undefined) page = Number(execFileSync("getconf", ["PAGE_SIZE"], { encoding: "utf8" }).trim());
    if (ticks === undefined) ticks = Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" }).trim());
    if (!Number.isFinite(page) || page <= 0 || !Number.isFinite(ticks) || ticks <= 0) throw new Error("invalid getconf values");
  };
  const parse = (pid: number): TreeNode | null => {
    try {
      initialize();
      const pageSize = page!, tickRate = ticks!;
      const stat = readText(`/proc/${pid}/stat`);
      const end = stat.lastIndexOf(")");
      const head = stat.slice(0, stat.indexOf(" "));
      const fields = stat.slice(end + 2).trim().split(/\s+/);
      const p = Number(head), ppid = Number(fields[1]), utime = Number(fields[11]), stime = Number(fields[12]);
      const cutime = Number(fields[13]), cstime = Number(fields[14]), start = fields[19]!;
      const rss = Number(fields[21]);
      if (![p,ppid,utime,stime,cutime,cstime,rss].every(Number.isFinite) || !start) return null;
      return { identity: { pid: p, start }, ppid, utime: utime * 1000 / tickRate, stime: stime * 1000 / tickRate, cutime: cutime * 1000 / tickRate, cstime: cstime * 1000 / tickRate, rssBytes: rss * pageSize };
    } catch { return null; }
  };
  return {
    identity(pid) { const n = parse(pid); return n?.identity ?? null; },
    read(root, previouslySeen = []) {
      try {
        initialize();
        const entries = readDir("/proc").filter((x) => /^\d+$/.test(x));
        const all = entries.map(Number).map(parse).filter((x): x is TreeNode => x !== null);
        const byPid = new Map(all.map((n) => [n.identity.pid, n]));
        const rootNode = parse(root.pid);
        if (!rootNode || rootNode.identity.start !== root.start) return { nodes: [] };
        const selected = new Map<number, TreeNode>([[root.pid, rootNode]]);
        for (const identity of previouslySeen) {
          const node = byPid.get(identity.pid);
          if (node?.identity.start === identity.start) selected.set(identity.pid, node);
        }
        let changed = true;
        while (changed) { changed = false; for (const n of byPid.values()) if (!selected.has(n.identity.pid) && selected.has(n.ppid)) { selected.set(n.identity.pid, n); changed = true; } }
        return { nodes: [...selected.values()] };
      } catch (e) { return { error: e instanceof Error ? e.message : String(e) }; }
    },
  };
}

export function linuxIdentity(pid: number): ProcessIdentity | null { return createLinuxReader().identity(pid); }
