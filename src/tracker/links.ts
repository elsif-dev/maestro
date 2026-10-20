import { TrackerError, type IssueTracker, type Link, type TicketDraft, type TicketKind } from "./tracker.ts";

export const RANK: Record<TicketKind, number> = { epic: 3, feature: 2, task: 1, bug: 0 };

export function checkParent(child: TicketKind | null, parent: TicketKind | null): void {
  if (child !== null && parent !== null && (parent === "bug" || RANK[parent] <= RANK[child])) {
    throw new TrackerError("hierarchy", `a ${child} cannot sit under a ${parent}`);
  }
}

export async function findCycle(blocked: number, blocker: number, blockedByOf: (n: number) => Promise<number[]>): Promise<number[] | null> {
  const queue: number[][] = [[blocker]];
  const seen = new Set([blocker]);
  for (let i = 0; i < queue.length; i++) {
    const path = queue[i]!;
    const node = path.at(-1)!;
    if (node === blocked) return path;
    for (const next of await blockedByOf(node)) {
      if (!seen.has(next)) { seen.add(next); queue.push([...path, next]); }
    }
  }
  return null;
}

export function cycleError(path: number[]): TrackerError {
  return new TrackerError("cycle", `blocking cycle: ${path.map(n => `#${n}`).join(" blocked by ")}`);
}

export function normalize(ref: string, l: Link): { kind: "parent"; child: string; parent: string } | { kind: "blocked"; blocked: string; blocker: string } {
  const keys = Object.keys(l);
  if (keys.length !== 1 || !["parent", "blockedBy", "blocks"].includes(keys[0]!)) {
    throw new TrackerError("invalid", "give exactly one of parent, blockedBy, blocks");
  }
  if ("parent" in l) return { kind: "parent", child: ref, parent: l.parent };
  if ("blockedBy" in l) return { kind: "blocked", blocked: ref, blocker: l.blockedBy };
  return { kind: "blocked", blocked: l.blocks, blocker: ref };
}

export function requireMethod<M extends "relations" | "link" | "unlink">(t: IssueTracker, m: M): NonNullable<IssueTracker[M]> {
  const method = t[m];
  if (!method) throw new TrackerError("unsupported", `${t.name} does not support ${m}`);
  return method.bind(t) as NonNullable<IssueTracker[M]>;
}

export function requireDraftSupport(t: IssueTracker, d: TicketDraft): void {
  if (d.parent !== undefined && !t.capabilities.has("parent")) throw new TrackerError("unsupported", `${t.name} does not support parent`);
  if (d.blockedBy?.length && !t.capabilities.has("blocking")) throw new TrackerError("unsupported", `${t.name} does not support blocking`);
}
