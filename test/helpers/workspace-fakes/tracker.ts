import type {
  IssueTracker, KindSupport, Link, Relations, SearchQuery, Ticket, TicketDraft, TicketPatch, TicketSummary,
} from "../../../src/tracker/tracker.ts";
import { KINDS, TrackerError } from "../../../src/tracker/tracker.ts";

type FailableMethod = "create" | "get" | "search" | "update" | "comment" | "relations" | "link" | "unlink" | "detect" | "setup";

function normalizeRef(ref: string): string {
  const match = /(\d+)\s*$/.exec(ref);
  if (!match) throw new TrackerError("bad_ref", `bad ref: ${ref}`);
  return `#${match[1]}`;
}

function summary(ticket: Ticket): TicketSummary {
  return { ref: ticket.ref, title: ticket.title, state: ticket.state, kind: ticket.kind };
}

export function createFakeTracker(): IssueTracker & { tickets: Ticket[]; failNext(method: FailableMethod, error: Error): void } {
  let counter = 0;
  const byRef = new Map<string, Ticket>();
  const comments = new Map<string, string[]>();
  const parentOf = new Map<string, string>();
  const childrenOf = new Map<string, Set<string>>();
  const blockedByOf = new Map<string, Set<string>>();
  const blocksOf = new Map<string, Set<string>>();
  const pendingFailures = new Map<FailableMethod, Error>();

  function checkFailure(method: FailableMethod): void {
    const error = pendingFailures.get(method);
    if (error) {
      pendingFailures.delete(method);
      throw error;
    }
  }

  function require(ref: string): Ticket {
    const normalized = normalizeRef(ref);
    const ticket = byRef.get(normalized);
    if (!ticket) throw new TrackerError("not_found", `ticket not found: ${ref}`);
    return ticket;
  }

  function addBlockedBy(ref: string, dep: string): void {
    if (!blockedByOf.has(ref)) blockedByOf.set(ref, new Set());
    blockedByOf.get(ref)!.add(dep);
    if (!blocksOf.has(dep)) blocksOf.set(dep, new Set());
    blocksOf.get(dep)!.add(ref);
  }

  function removeBlockedBy(ref: string, dep: string): void {
    blockedByOf.get(ref)?.delete(dep);
    blocksOf.get(dep)?.delete(ref);
  }

  const tracker: IssueTracker & { tickets: Ticket[]; failNext(method: FailableMethod, error: Error): void } = {
    name: "github",
    capabilities: new Set(),

    async detect(): Promise<KindSupport[]> {
      checkFailure("detect");
      return KINDS.map((kind) => ({ kind, via: "label" }));
    },

    async setup(): Promise<KindSupport[]> {
      checkFailure("setup");
      tracker.capabilities = new Set(["types", "parent", "blocking"]);
      return KINDS.map((kind) => ({ kind, via: "label" }));
    },

    async create(d: TicketDraft): Promise<Ticket> {
      checkFailure("create");
      counter += 1;
      const ref = `#${counter}`;
      const ticket: Ticket = {
        ref, url: `https://fake-tracker.test/issues/${counter}`, title: d.title, body: d.body, kind: d.kind,
        severity: d.severity ?? null, priority: d.priority ?? null, state: "open", labels: d.labels ?? [], assignees: [],
      };
      byRef.set(ref, ticket);
      if (d.parent) {
        const parent = require(d.parent);
        parentOf.set(ref, parent.ref);
        if (!childrenOf.has(parent.ref)) childrenOf.set(parent.ref, new Set());
        childrenOf.get(parent.ref)!.add(ref);
      }
      for (const dep of d.blockedBy ?? []) {
        require(dep);
        addBlockedBy(ref, dep);
      }
      return ticket;
    },

    async get(ref: string): Promise<Ticket> {
      checkFailure("get");
      return require(ref);
    },

    async search(q: SearchQuery): Promise<Ticket[]> {
      checkFailure("search");
      const state = q.state ?? "open";
      let results = [...byRef.values()].filter((ticket) => {
        if (q.kind && ticket.kind !== q.kind) return false;
        if (state !== "all" && ticket.state !== state) return false;
        const text = q.text.toLowerCase();
        return !text || ticket.title.toLowerCase().includes(text) || ticket.body.toLowerCase().includes(text);
      });
      if (q.limit !== undefined) results = results.slice(0, q.limit);
      return results;
    },

    async update(ref: string, p: TicketPatch): Promise<Ticket> {
      checkFailure("update");
      const ticket = require(ref);
      if (p.title !== undefined) ticket.title = p.title;
      if (p.body !== undefined) ticket.body = p.body;
      if (p.state !== undefined) ticket.state = p.state;
      if (p.kind !== undefined) ticket.kind = p.kind;
      if (p.severity !== undefined) ticket.severity = p.severity;
      if (p.priority !== undefined) ticket.priority = p.priority;
      if (p.addLabels) ticket.labels = [...new Set([...ticket.labels, ...p.addLabels])];
      if (p.removeLabels) ticket.labels = ticket.labels.filter((l) => !p.removeLabels!.includes(l));
      if (p.assignees !== undefined) ticket.assignees = p.assignees;
      if (p.addAssignees) ticket.assignees = [...new Set([...ticket.assignees, ...p.addAssignees])];
      if (p.removeAssignees) ticket.assignees = ticket.assignees.filter((a) => !p.removeAssignees!.includes(a));
      return ticket;
    },

    async comment(ref: string, body: string): Promise<void> {
      checkFailure("comment");
      const ticket = require(ref);
      if (!comments.has(ticket.ref)) comments.set(ticket.ref, []);
      comments.get(ticket.ref)!.push(body);
    },

    async relations(ref: string): Promise<Relations> {
      checkFailure("relations");
      const ticket = require(ref);
      const parentRef = parentOf.get(ticket.ref);
      return {
        parent: parentRef ? summary(require(parentRef)) : null,
        children: [...(childrenOf.get(ticket.ref) ?? [])].map((r) => summary(require(r))),
        blockedBy: [...(blockedByOf.get(ticket.ref) ?? [])].map((r) => summary(require(r))),
        blocking: [...(blocksOf.get(ticket.ref) ?? [])].map((r) => summary(require(r))),
      };
    },

    async link(ref: string, l: Link): Promise<void> {
      checkFailure("link");
      const ticket = require(ref);
      if ("parent" in l) {
        const parent = require(l.parent);
        parentOf.set(ticket.ref, parent.ref);
        if (!childrenOf.has(parent.ref)) childrenOf.set(parent.ref, new Set());
        childrenOf.get(parent.ref)!.add(ticket.ref);
      } else if ("blockedBy" in l) {
        require(l.blockedBy);
        addBlockedBy(ticket.ref, l.blockedBy);
      } else {
        require(l.blocks);
        addBlockedBy(l.blocks, ticket.ref);
      }
    },

    async unlink(ref: string, l: Link): Promise<void> {
      checkFailure("unlink");
      const ticket = require(ref);
      if ("parent" in l) {
        const parentRef = parentOf.get(ticket.ref);
        if (parentRef === l.parent) {
          parentOf.delete(ticket.ref);
          childrenOf.get(parentRef)?.delete(ticket.ref);
        }
      } else if ("blockedBy" in l) {
        removeBlockedBy(ticket.ref, l.blockedBy);
      } else {
        removeBlockedBy(l.blocks, ticket.ref);
      }
    },

    failNext(method: FailableMethod, error: Error): void {
      pendingFailures.set(method, error);
    },

    get tickets(): Ticket[] {
      return [...byRef.values()];
    },
  };

  return tracker;
}
