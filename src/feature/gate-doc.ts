import { createHash } from "node:crypto";
import { GateError } from "./gate-error.ts";
import type { GateEvent } from "../store/store.ts";

const START = "<!-- maestro:gate-audit:start -->";
const END = "<!-- maestro:gate-audit:end -->";

function normalizedDocument(text: string, path?: string): string {
  const normalized = text.replace(/\r\n/g, "\n");
  const starts = [...normalized.matchAll(/<!-- maestro:gate-audit:start -->/g)];
  const ends = [...normalized.matchAll(/<!-- maestro:gate-audit:end -->/g)];
  if (starts.length !== ends.length || starts.length > 1 || (starts.length === 1 && starts[0]!.index! > ends[0]!.index!)) {
    throw new GateError("invalid_audit", `Invalid gate audit markers${path ? ` in ${path}` : ""}.`, { path });
  }
  let result = normalized;
  if (starts.length === 1) {
    const start = starts[0]!.index!;
    const end = ends[0]!.index! + END.length;
    result = result.slice(0, start) + result.slice(end);
  }
  const statuses = [...result.matchAll(/^\*\*Status:\*\*[^\n]*$/gm)];
  if (statuses.length !== 1) {
    throw new GateError("missing_status", `Expected exactly one **Status:** header${path ? ` in ${path}` : ""}.`, { path });
  }
  const status = statuses[0]!;
  const idx = status.index!;
  return result.slice(0, idx) + result.slice(idx + status[0].length);
}

export function revisionHash(text: string, path?: string): string {
  return createHash("sha256").update(normalizedDocument(text, path), "utf8").digest("hex");
}

function safe(value: unknown): string {
  return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/([\\`*_{}\[\]])/g, "\\$1").replace(/[\r\n]+/g, " ").trim();
}
function fullHash(value: unknown): string { return safe(value); }
function data(event: GateEvent): Record<string, unknown> {
  return event.data && typeof event.data === "object" ? event.data as Record<string, unknown> : {};
}
function list(value: unknown): unknown[] { return Array.isArray(value) ? value : []; }

/** Render a deterministic, readable projection of append-only gate events. */
export function renderGateAudit(text: string, events: GateEvent[]): string {
  const blocks: string[] = [];
  let feature = "unknown";
  let stage = "unknown";
  for (const event of events) {
    feature = event.key || feature;
    stage = event.stage || stage;
    const d = data(event);
    if (event.type === "round") {
      const findings = list(d.findings).map(item => {
        const finding = item && typeof item === "object" ? item as Record<string, unknown> : { text: item };
        const blocking = finding.blocking === true;
        const reason = blocking ? `blocking: ${safe(finding.reason)}` : "nit";
        const lines = [`- Finding (${reason}): ${safe(finding.text ?? finding.finding)}.`];
        if (finding.reason_text || finding.detail) lines.push(`  Reason: ${safe(finding.reason_text ?? finding.detail)}`);
        return lines.join("\n");
      });
      const attempts = list(d.attempt_run_ids ?? d.attempts).map(a => {
        if (typeof a === "string") return safe(a);
        const entry = a && typeof a === "object" ? a as Record<string, unknown> : {};
        return `${safe(entry.status ?? entry.outcome)} ${safe(entry.run_id ?? entry.id)}`.trim();
      });
      const storedOutcome = d.outcome ?? (d.effective_blocking ? "blocked" : "approved");
      const outcome = storedOutcome === "approve" ? "approved" : safe(storedOutcome);
      const lines = [`### Round ${safe(d.round_number ?? d.round)} — ${outcome}`,
        `- Revision: ${fullHash(d.revision_hash)}; critic run ${safe(d.critic_run_id)}${d.attempt_outcome ? `; ${safe(d.attempt_outcome)}` : ""}.`];
      if (attempts.length) lines.push(`- Attempts: ${attempts.join("; ")}.`);
      lines.push(...findings);
      if (d.strongest_objection !== undefined) lines.push(`- Strongest objection: ${safe(d.strongest_objection)}`);
      if (typeof d.same_runtime === "boolean") lines.push(d.same_runtime
        ? "- Same runtime: yes — critic and author used the same runtime."
        : "- Same runtime: no.");
      blocks.push(lines.join("\n"));
    } else if (event.type === "author_revision") {
      blocks.push(`### Author revision\n- ${fullHash(d.previous_revision_hash)} → ${fullHash(d.revision_hash)} — author revised the stage document.`);
    } else if (event.type === "escalation") {
      blocks.push(["### Escalation", `- Author position: ${safe(d.author_position)}`, `- Critic position: ${safe(d.critic_position)}`,
        ...list(d.open_blocking_findings ?? d.open_findings).map(f => `- Open blocking finding: ${safe(f)}`),
        `- Strongest objection: ${safe(d.strongest_objection)}`].join("\n"));
    } else if (event.type === "human_verdict") {
      const verdict = d.verdict === "changes_requested" || d.verdict === "changes-requested" ? "Changes requested" : safe(d.verdict);
      blocks.push(["### Human verdict", `- ${verdict}; revision: ${fullHash(d.revision_hash)}.`, `- Reason: “${safe(d.reason)}.”`,
        `- Path: ${safe(d.path_classification ?? d.source ?? "human controlled")}.`].join("\n"));
    } else if (event.type === "human_path") {
      blocks.push(`### Human path\n- Entry reason: ${safe(d.reason ?? d.entry_reason)}; revision: ${fullHash(d.revision_hash)}.`);
    }
  }
  const body = [`## Gate audit`, `Generated from stored events. Feature ${safe(feature)}, stage ${safe(stage)}.`, ...blocks].join("\n\n");
  const block = `${START}\n${body}\n${END}`;
  const startCount = text.split(START).length - 1;
  const endCount = text.split(END).length - 1;
  const startIndex = text.indexOf(START);
  const endIndex = text.indexOf(END);
  const path = events[0]?.path;
  if (startCount !== endCount || startCount > 1 || (startCount === 1 && startIndex > endIndex)) {
    throw new GateError("invalid_audit", `Invalid gate audit markers${path ? ` in ${path}` : ""}.`, { path });
  }
  if (startCount === 1) {
    const start = startIndex;
    const end = endIndex + END.length;
    return text.slice(0, start) + block + text.slice(end);
  }
  // Keep every byte outside the markers identical to the source so hashing the
  // document with the block removed yields the pre-audit revision exactly.
  return `${text}${block}`;
}
