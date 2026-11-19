import type { FeatureRef } from "./ref.ts";
import type { GateEvent, GateEvents } from "../store/store.ts";
import { git } from "../worktree/worktree.ts";

type Data = Record<string, unknown>;
const data = (event: GateEvent): Data => event.data && typeof event.data === "object" ? event.data as Data : {};
const string = (value: unknown): string => typeof value === "string" ? value : "";
const approvingVerdict = (event: GateEvent): boolean => {
  const verdict = string(data(event).verdict);
  return event.type === "human_verdict" && (verdict === "approve" || verdict === "approved");
};

export type GateWaitInput = {
  root: string;
  env: Record<string, string>;
  ref: FeatureRef;
  stage: "hld" | "qa-plan" | "plan";
  path: string;
  events: GateEvents;
  hash: string;
  commit: string;
  now?: () => number;
};

/** Records one durable wait per approved revision, derived only from this gate's raw events. */
export function recordGateWait(o: GateWaitInput): void {
  const events = o.events.forGate(o.ref.key, o.stage, o.path);
  const uniqueKey = `gate-wait-${o.hash}`;
  if (events.some((event) => event.unique_key === uniqueKey)) return;

  const roundsForHash = events.filter((event) => event.type === "round" && data(event).revision_hash === o.hash);
  const humanVerdict = events.filter(approvingVerdict).findLast((event) => data(event).revision_hash === o.hash);
  const gateStart = events.find((event) => event.type === "gate_start" && data(event).revision_hash === o.hash);

  let boundary = -1;
  events.forEach((event, index) => {
    const eventData = data(event);
    if (event.type === "gate_wait" ||
      (event.type === "round" && eventData.outcome === "approve" && eventData.revision_hash !== o.hash) ||
      (approvingVerdict(event) && eventData.revision_hash !== o.hash)) boundary = index;
  });
  const escalationInEpisode = events.some((event, index) => event.type === "escalation" && index > boundary);

  let cohort: "critic-approved" | "escalated" | "human-path";
  let readyAt: number | undefined;
  let readySource: "gate_start" | "ready_commit" = "gate_start";
  if (roundsForHash.some((event) => data(event).outcome === "approve") && !humanVerdict) {
    cohort = "critic-approved";
    readyAt = gateStart?.at;
  } else if (humanVerdict && escalationInEpisode) {
    cohort = "escalated";
    readyAt = gateStart?.at;
  } else if (humanVerdict && data(humanVerdict).source === "pre-opt-in ask" && data(humanVerdict).path_reason === "pre-opt-in ask") {
    cohort = "human-path";
    const parsed = Date.parse(string(data(humanVerdict).ready_at));
    readyAt = Number.isNaN(parsed) ? undefined : parsed;
    const anyGateStart = events.some((event) => event.type === "gate_start" && event.at === readyAt);
    readySource = readyAt !== undefined && !anyGateStart ? "ready_commit" : "gate_start";
  } else if (humanVerdict) {
    cohort = "human-path";
    readyAt = gateStart?.at;
  } else if (!humanVerdict && roundsForHash.length === 0 && gateStart) {
    cohort = "human-path";
    readyAt = gateStart.at;
  } else return;

  if (readyAt === undefined) return;
  const seconds = git(o.root, o.env, "show", "-s", "--format=%ct", o.commit);
  if (!/^\d+$/.test(seconds)) return;
  const approvalAt = Number(seconds) * 1000;
  o.events.appendOnce({
    key: o.ref.key,
    stage: o.stage,
    path: o.path,
    version: 1,
    type: "gate_wait",
    unique_key: uniqueKey,
    at: o.now ? o.now() : Date.now(),
    revision_hash: o.hash,
    data: {
      revision_hash: o.hash,
      cohort,
      ready_at: new Date(readyAt).toISOString(),
      ready_source: readySource,
      approval_commit: o.commit,
      approval_at: new Date(approvalAt).toISOString(),
      wait_ms: approvalAt - readyAt,
    },
  });
}
