import type { GateEvent } from "../store/store.ts";

export const PRE_OPT_IN_SOURCE = "pre-opt-in ask";

export type AuditFinding = { text: string; blocking: boolean; reason?: string };
export type RoundVerdict = "approved" | "blocked" | "failed";
export type GateVerdict = RoundVerdict | "escalated" | "changes-requested";
export type HumanVerdict = "approved" | "changes-requested";

export type AuditRound = {
  round_number: number;
  findings: AuditFinding[];
  verdict: RoundVerdict;
  strongest_objection?: string;
  same_runtime?: boolean;
  failure_reason?: string;
};

export type AuditEscalation = {
  author_position: string;
  critic_position: string;
  open_blocking_findings: string[];
  strongest_objection: string;
};

export type AuditGate = {
  stage: "hld" | "qa-plan" | "plan";
  path: string;
  rounds: AuditRound[];
  verdict: GateVerdict;
  escalation?: AuditEscalation;
  human_verdict?: HumanVerdict;
  human_reason?: string;
  human_path?: true;
  source?: string;
  path_reason?: string;
  revision_hash?: string;
  ready_at?: string;
  opted_in_at?: string;
};

/** The fields carried by a pre-opt-in human verdict, kept distinct from `source` fallbacks. */
export type PreOptInVerdict = {
  source: string;
  path_reason: string;
  reason: string;
  revision_hash: string;
  ready_at: string;
  opted_in_at: string;
};

/** The latest recorded wait for one plan gate, projected from its gate_wait event. */
export type AuditWait = {
  stage: "hld" | "qa-plan" | "plan";
  path: string;
  revision_hash: string;
  cohort: "critic-approved" | "escalated" | "human-path";
  ready_at: string;
  ready_source: "gate_start" | "ready_commit";
  approval_commit: string;
  approval_at: string;
  wait_ms: number;
};

export type FeatureAudit = { feature_key: string; gates: AuditGate[]; waits?: AuditWait[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAuditFinding(value: unknown): value is AuditFinding {
  if (!isRecord(value)) return false;
  if (typeof value.text !== "string" || typeof value.blocking !== "boolean") return false;
  if (value.reason !== undefined && typeof value.reason !== "string") return false;
  return true;
}

function isAuditRound(value: unknown): value is AuditRound {
  if (!isRecord(value)) return false;
  if (typeof value.round_number !== "number") return false;
  if (!Array.isArray(value.findings) || !value.findings.every(isAuditFinding)) return false;
  if (value.verdict !== "approved" && value.verdict !== "blocked" && value.verdict !== "failed") return false;
  if (value.strongest_objection !== undefined && typeof value.strongest_objection !== "string") return false;
  if (value.same_runtime !== undefined && typeof value.same_runtime !== "boolean") return false;
  if (value.failure_reason !== undefined && typeof value.failure_reason !== "string") return false;
  return true;
}

function isAuditEscalation(value: unknown): value is AuditEscalation {
  if (!isRecord(value)) return false;
  if (typeof value.author_position !== "string" || typeof value.critic_position !== "string") return false;
  if (typeof value.strongest_objection !== "string") return false;
  if (!Array.isArray(value.open_blocking_findings) || !value.open_blocking_findings.every((v) => typeof v === "string")) return false;
  return true;
}

function isAuditGate(value: unknown): value is AuditGate {
  if (!isRecord(value)) return false;
  if (value.stage !== "hld" && value.stage !== "qa-plan" && value.stage !== "plan") return false;
  if (typeof value.path !== "string") return false;
  if (!Array.isArray(value.rounds) || !value.rounds.every(isAuditRound)) return false;
  const verdict = value.verdict;
  if (verdict !== "approved" && verdict !== "blocked" && verdict !== "failed" && verdict !== "escalated" && verdict !== "changes-requested") return false;
  if (value.escalation !== undefined && !isAuditEscalation(value.escalation)) return false;
  if (value.human_verdict !== undefined && value.human_verdict !== "approved" && value.human_verdict !== "changes-requested") return false;
  if (value.human_reason !== undefined && typeof value.human_reason !== "string") return false;
  if (value.human_path !== undefined && value.human_path !== true) return false;
  return true;
}

/** The fields a gate_wait event stores in its data; stage and path come from the gate identity. */
export type GateWaitData = Pick<AuditWait, "revision_hash" | "cohort" | "ready_at" | "ready_source" | "approval_commit" | "approval_at" | "wait_ms">;

/** Validates the payload a gate_wait writer actually stores. */
export function isAuditWait(value: unknown): value is GateWaitData {
  if (!isRecord(value)) return false;
  if (typeof value.revision_hash !== "string") return false;
  if (value.cohort !== "critic-approved" && value.cohort !== "escalated" && value.cohort !== "human-path") return false;
  if (typeof value.ready_at !== "string") return false;
  if (value.ready_source !== "gate_start" && value.ready_source !== "ready_commit") return false;
  if (typeof value.approval_commit !== "string" || typeof value.approval_at !== "string") return false;
  return typeof value.wait_ms === "number";
}

function isAuditWaitSnapshot(value: unknown): value is AuditWait {
  if (!isRecord(value)) return false;
  const data: unknown = value;
  if (!isAuditWait(data)) return false;
  if (value.stage !== "hld" && value.stage !== "qa-plan" && value.stage !== "plan") return false;
  return typeof value.path === "string";
}

/** Validates a stored audit snapshot's shape before it is trusted as a FeatureAudit. */
export function isFeatureAudit(value: unknown): value is FeatureAudit {
  if (!isRecord(value)) return false;
  if (typeof value.feature_key !== "string") return false;
  if (!Array.isArray(value.gates) || !value.gates.every(isAuditGate)) return false;
  return value.waits === undefined || (Array.isArray(value.waits) && value.waits.every(isAuditWaitSnapshot));
}

export type AuditEntry =
  | { kind: "round"; event: GateEvent; data: Record<string, unknown>; round: AuditRound }
  | { kind: "author_revision"; event: GateEvent; data: Record<string, unknown> }
  | { kind: "escalation"; event: GateEvent; data: Record<string, unknown>; escalation: AuditEscalation }
  | { kind: "human_verdict"; event: GateEvent; data: Record<string, unknown>; humanVerdict?: HumanVerdict }
  | { kind: "human_path"; event: GateEvent; data: Record<string, unknown> };

export type NormalizedGateEvents = {
  feature: string;
  stage: string;
  entries: AuditEntry[];
  rounds: AuditRound[];
  escalation?: AuditEscalation;
  humanVerdict?: HumanVerdict;
  humanReason?: string;
  preOptInVerdict?: PreOptInVerdict;
  humanPath: boolean;
  verdict: GateVerdict;
  reportable: boolean;
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function text(value: unknown): string {
  return String(value ?? "");
}

/** The stored outcome as rendered text; `approve` is the F2 spelling of `approved`. */
export function gateOutcome(data: Record<string, unknown>): string {
  const stored = data.outcome ?? (data.effective_blocking ? "blocked" : "approved");
  return stored === "approve" ? "approved" : text(stored);
}

/** Audit projections require an explicit outcome; Markdown rendering preserves its fallback. */
export function assertAuditRoundOutcomes(events: GateEvent[]): void {
  for (const event of events) {
    if (event.type !== "round") continue;
    const outcome = record(event.data).outcome;
    if (outcome !== "approve" && outcome !== "approved" && outcome !== "blocked" && outcome !== "failed") {
      throw new Error(`unsupported gate round outcome: ${outcome === undefined ? "missing" : String(outcome)}`);
    }
  }
}

function roundVerdict(data: Record<string, unknown>): RoundVerdict {
  const outcome = gateOutcome(data);
  return outcome === "blocked" ? "blocked" : outcome === "failed" ? "failed" : "approved";
}

function findingsOf(value: unknown): AuditFinding[] {
  return array(value).map((item) => {
    if (item && typeof item === "object") {
      const finding = item as Record<string, unknown>;
      const result: AuditFinding = { text: text(finding.text ?? finding.finding), blocking: finding.blocking === true };
      if (finding.reason !== undefined) result.reason = text(finding.reason);
      return result;
    }
    return { text: text(item), blocking: false };
  });
}

function roundOf(data: Record<string, unknown>): AuditRound {
  const verdict = roundVerdict(data);
  const round: AuditRound = {
    round_number: Number(data.round_number ?? data.round ?? 0),
    findings: findingsOf(data.findings),
    verdict,
  };
  // Critic-only evidence is never invented for a failed round.
  if (verdict !== "failed" && data.strongest_objection !== undefined) round.strongest_objection = text(data.strongest_objection);
  if (verdict !== "failed" && typeof data.same_runtime === "boolean") round.same_runtime = data.same_runtime;
  if (verdict === "failed" && data.failure_reason !== undefined) round.failure_reason = text(data.failure_reason);
  return round;
}

function escalationOf(data: Record<string, unknown>): AuditEscalation {
  return {
    author_position: text(data.author_position),
    critic_position: text(data.critic_position),
    open_blocking_findings: array(data.open_blocking_findings ?? data.open_findings).map(text),
    strongest_objection: text(data.strongest_objection),
  };
}

function humanVerdictOf(data: Record<string, unknown>): HumanVerdict | undefined {
  if (data.verdict === "approve" || data.verdict === "approved") return "approved";
  if (data.verdict === "changes-requested" || data.verdict === "changes_requested") return "changes-requested";
  return undefined;
}

/** Pure, store-order normalization shared by the structured projection and the Markdown renderer. */
export function normalizeGateEvents(events: GateEvent[]): NormalizedGateEvents {
  let feature = "unknown";
  let stage = "unknown";
  const entries: AuditEntry[] = [];
  for (const event of events) {
    if (event.key) feature = event.key;
    if (event.stage) stage = event.stage;
    const data = record(event.data);
    if (event.type === "round") entries.push({ kind: "round", event, data, round: roundOf(data) });
    else if (event.type === "author_revision") entries.push({ kind: "author_revision", event, data });
    else if (event.type === "escalation") entries.push({ kind: "escalation", event, data, escalation: escalationOf(data) });
    else if (event.type === "human_verdict") entries.push({ kind: "human_verdict", event, data, humanVerdict: humanVerdictOf(data) });
    else if (event.type === "human_path") entries.push({ kind: "human_path", event, data });
  }

  const rounds: AuditRound[] = [];
  let escalation: AuditEscalation | undefined;
  let humanVerdict: HumanVerdict | undefined;
  let humanReason: string | undefined;
  let preOptInVerdict: PreOptInVerdict | undefined;
  let humanPath = false;
  let humanVerdictEvents = 0;
  for (const entry of entries) {
    if (entry.kind === "round") rounds.push(entry.round);
    else if (entry.kind === "escalation") escalation = entry.escalation;
    else if (entry.kind === "human_verdict") {
      humanVerdictEvents++;
      if (entry.humanVerdict) humanVerdict = entry.humanVerdict;
      if (entry.data.reason !== undefined) humanReason = text(entry.data.reason);
      if (entry.data.source === PRE_OPT_IN_SOURCE) {
        preOptInVerdict = {
          source: text(entry.data.source),
          path_reason: text(entry.data.path_reason),
          reason: text(entry.data.reason),
          revision_hash: text(entry.data.revision_hash),
          ready_at: text(entry.data.ready_at),
          opted_in_at: text(entry.data.opted_in_at),
        };
      }
    } else if (entry.kind === "human_path") humanPath = true;
  }

  const verdict: GateVerdict = humanVerdict ?? rounds.at(-1)?.verdict ?? "escalated";
  return {
    feature,
    stage,
    entries,
    rounds,
    ...(escalation ? { escalation } : {}),
    ...(humanVerdict ? { humanVerdict } : {}),
    ...(humanReason !== undefined ? { humanReason } : {}),
    ...(preOptInVerdict ? { preOptInVerdict } : {}),
    humanPath,
    verdict,
    reportable: rounds.length > 0 || humanVerdictEvents > 0,
  };
}
