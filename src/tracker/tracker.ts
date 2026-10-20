export type TicketKind = "epic" | "feature" | "task" | "bug";
export const KINDS: readonly TicketKind[] = ["epic", "feature", "task", "bug"];
export type Severity = 0 | 1 | 2 | 3;
export type Priority = 0 | 1 | 2 | 3;
export type TrackerName = "github";
/** "types": the tracker has native ticket types. Slice 2 adds "parent" and "blocking". */
export type TrackerCapability = "types" | "parent" | "blocking";
export type KindSupport = { kind: TicketKind; via: "type" | "label" | "missing"; name?: string };
export type Ticket = {
  ref: string;
  url: string;
  title: string;
  body: string;
  kind: TicketKind | null;
  severity: Severity | null;
  priority: Priority | null;
  state: "open" | "closed";
  labels: string[];
  assignees: string[];
};
export type TicketSummary = { ref: string; title: string; state: "open" | "closed"; kind: TicketKind | null };
export type Relations = { parent: TicketSummary | null; children: TicketSummary[]; blockedBy: TicketSummary[]; blocking: TicketSummary[] };
export type Link = { parent: string } | { blockedBy: string } | { blocks: string };
export type TicketDraft = { kind: TicketKind; title: string; body: string; labels?: string[]; severity?: Severity; priority?: Priority; parent?: string; blockedBy?: string[] };
export type TicketPatch = {
  title?: string; body?: string; state?: "open" | "closed"; kind?: TicketKind;
  severity?: Severity | null; priority?: Priority | null; addLabels?: string[]; removeLabels?: string[];
  assignees?: string[]; addAssignees?: string[]; removeAssignees?: string[];
};
export type SearchQuery = { text: string; kind?: TicketKind; state?: "open" | "closed" | "all"; limit?: number };

export interface IssueTracker {
  name: TrackerName;
  /** Filled by `detect`; empty until then. */
  capabilities: Set<TrackerCapability>;
  /** Per kind: a native type, a label, or missing. */
  detect(): Promise<KindSupport[]>;
  /** Creates the missing kind labels and the severity labels; returns the new detection. */
  setup(): Promise<KindSupport[]>;
  create(d: TicketDraft): Promise<Ticket>;
  /** `ref` is "#12", "12" or the issue's URL in this repo. */
  get(ref: string): Promise<Ticket>;
  search(q: SearchQuery): Promise<Ticket[]>;
  update(ref: string, p: TicketPatch): Promise<Ticket>;
  comment(ref: string, body: string): Promise<void>;
  relations?(ref: string): Promise<Relations>;
  link?(ref: string, l: Link): Promise<void>;
  unlink?(ref: string, l: Link): Promise<void>;
}

export class TrackerUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TrackerUnavailable";
  }
}

export type TrackerErrorCode = "no_repo" | "off" | "not_found" | "forbidden" | "invalid" | "rate_limited" | "kind_missing" | "type_dropped" | "severity_not_bug" | "priority_kind" | "p0_not_security" | "security_not_p0" | "bad_ref" | "unsupported" | "limit" | "cycle" | "hierarchy";

export class TrackerError extends Error {
  code: TrackerErrorCode;

  constructor(code: TrackerErrorCode, message: string) {
    super(message);
    this.name = "TrackerError";
    this.code = code;
  }
}
