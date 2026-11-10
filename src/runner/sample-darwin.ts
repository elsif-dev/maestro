import type { ProcessIdentity, TreeNode, TreeReader } from "./sample.ts";

export const DARWIN_PS_ARGS = ["-axo", "pid=,ppid=,time=,rss=,lstart="];

export function createDarwinReader(deps: { run: (args: string[]) => { stdout: string; status: number | null } }): TreeReader {
  return {
    identity(pid: number) {
      try {
        const result = deps.run(DARWIN_PS_ARGS);
        if (result.status !== 0) return null;
        for (const line of result.stdout.trim().split(/\r?\n/).filter(Boolean)) {
          const match = /^\s*(\d+)\s+\d+\s+\S+\s+\d+\s+(.+?)\s*$/.exec(line);
          if (match && Number(match[1]) === pid) return { pid, start: match[2]! };
        }
      } catch {}
      return null;
    },
    read(root: ProcessIdentity, previouslySeen: ProcessIdentity[] = []) {
      try {
        const result = deps.run(DARWIN_PS_ARGS);
        if (result.status !== 0) return { error: "ps failed" };
        const lines = result.stdout.trim().split(/\r?\n/).filter(Boolean);
        if (!lines.length) return { error: "invalid ps output" };
        const nodes: TreeNode[] = [];
        for (const line of lines) {
          const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
          if (!m) return { error: "invalid ps row" };
          const pid = Number(m[1]), ppid = Number(m[2]), user = parseTime(m[3]!), rss = Number(m[4]);
          if (![pid,ppid,user,rss].every(Number.isFinite)) return { error: "invalid ps row" };
          nodes.push({ identity: { pid, start: m[5]! }, ppid, utime: user, stime: 0, cutime: 0, cstime: 0, rssBytes: rss * 1024 });
        }
        const byPid = new Map(nodes.map((n) => [n.identity.pid, n]));
        const rootNode = byPid.get(root.pid);
        if (!rootNode || rootNode.identity.start !== root.start) return { error: "root process unavailable" };
        const tree = [rootNode];
        for (const identity of previouslySeen) {
          const node = byPid.get(identity.pid);
          if (node?.identity.start === identity.start && !tree.includes(node)) tree.push(node);
        }
        for (let i=0; i<tree.length; i++) for (const n of nodes) if (n.ppid === tree[i]!.identity.pid && !tree.includes(n)) tree.push(n);
        return { nodes: tree };
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}

function parseTime(value: string): number {
  const parts = value.split(":").map(Number);
  if (parts.some((x) => !Number.isFinite(x))) return NaN;
  return (parts.length === 3 ? parts[0]! * 3600 + parts[1]! * 60 + parts[2]! : parts.length === 2 ? parts[0]! * 60 + parts[1]! : parts[0]!) * 1000;
}
