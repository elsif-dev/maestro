import type { AuditGate, AuditRound, FeatureAudit } from "../feature/gate-audit-events.ts";

const START = "<!-- maestro:agent-approved-gates:start -->";
const END = "<!-- maestro:agent-approved-gates:end -->";

function markdownText(value: string): string {
  return value
    .replace(/\r\n?|\n/g, " ")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/([\\`*{}\[\]()#+.!|])/g, "\\$1");
}

function stageName(stage: AuditGate["stage"]): string {
  return stage === "hld" ? "HLD" : stage === "qa-plan" ? "QA plan" : "Plan";
}

function roundLines(round: AuditRound): string[] {
  const lines = [`Round ${round.round_number} — ${markdownText(round.verdict)}`];
  for (const finding of round.findings) {
    lines.push(`- Finding (${finding.blocking ? "blocking" : "non-blocking"}): ${markdownText(finding.text)}`);
    if (finding.reason !== undefined) lines.push(`  - Blocking reason: ${markdownText(finding.reason)}`);
  }
  if (round.strongest_objection !== undefined) lines.push(`- Strongest objection: ${markdownText(round.strongest_objection)}`);
  if (round.failure_reason !== undefined) lines.push(`- Failure reason: ${markdownText(round.failure_reason)}`);
  if (round.same_runtime !== undefined) lines.push(`- Same runtime: ${round.same_runtime ? "yes" : "no"}`);
  return lines;
}

export function renderAgentGates(audit: FeatureAudit): string {
  const lines = ["## Agent-approved gates", "", `Feature: ${markdownText(audit.feature_key)}`];
  for (const gate of audit.gates) {
    lines.push("", `### ${stageName(gate.stage)} — ${markdownText(gate.verdict)}`, `Path: ${markdownText(gate.path)}`);
    for (const round of gate.rounds) lines.push(...roundLines(round));
    if (gate.escalation) {
      lines.push("- Escalation:", `  - Author position: ${markdownText(gate.escalation.author_position)}`,
        `  - Critic position: ${markdownText(gate.escalation.critic_position)}`,
        `  - Strongest objection: ${markdownText(gate.escalation.strongest_objection)}`);
      for (const finding of gate.escalation.open_blocking_findings) lines.push(`  - Open blocking finding: ${markdownText(finding)}`);
    }
    if (gate.human_verdict !== undefined) lines.push(`- Human verdict: ${markdownText(gate.human_verdict)}`);
    if (gate.human_reason !== undefined) lines.push(`- Human reason: ${markdownText(gate.human_reason)}`);
  }
  return lines.join("\n");
}

type MarkerPair = { start: number; startEnd: number; end: number; endEnd: number };

function markerLines(body: string): { starts: number[]; ends: number[]; pair?: MarkerPair } {
  const starts: number[] = [];
  const ends: number[] = [];
  const lines = body.matchAll(/(^|\n)([^\n]*)(?=\n|$)/g);
  for (const match of lines) {
    const line = match[2]!.replace(/\r$/, "");
    const start = match.index! + match[1]!.length;
    if (line === START) starts.push(start);
    if (line === END) ends.push(start);
  }
  if (starts.length === 1 && ends.length === 1) {
    return { starts, ends, pair: { start: starts[0]!, startEnd: starts[0]! + START.length, end: ends[0]!, endEnd: ends[0]! + END.length } };
  }
  return { starts, ends };
}

export function validateAgentGatesMarkers(body: string): void {
  const { starts, ends } = markerLines(body);
  if (starts.length === 0 && ends.length === 0) return;
  if (starts.length !== 1 || ends.length !== 1 || starts[0]! >= ends[0]!) {
    throw new Error("Invalid Agent-approved gates marker structure in PR body");
  }
}

function trailingNewlines(text: string): string {
  return text.match(/(?:\r?\n)*$/)![0];
}

function trimEndNewlines(text: string): string {
  return text.slice(0, text.length - trailingNewlines(text).length);
}

function insert(body: string, audit: FeatureAudit, newline: string): string {
  const rendered = renderAgentGates(audit).replace(/\n/g, newline);
  const block = `${START}${newline}${rendered}${newline}${END}`;
  const closing = /(?:^|\n)(Closes #\d+)[ \t]*(?:\r?\n[ \t]*)*$/.exec(body);
  if (closing) {
    const lineStart = closing.index + closing[0]!.indexOf(closing[1]!);
    const before = body.slice(0, lineStart);
    const tail = body.slice(lineStart);
    const trimmed = trimEndNewlines(before);
    return `${trimmed}${trimmed ? newline + newline : ""}${block}${newline}${newline}${tail}`;
  }

  const trail = trailingNewlines(body);
  const trimmed = body.slice(0, body.length - trail.length);
  return `${trimmed}${trimmed ? newline + newline : ""}${block}${trail}`;
}

function removeInsertionSeparators(before: string, after: string, newline: string): string {
  const p = trimEndNewlines(before);
  const s = after.replace(/^(?:\r?\n)*/, "");
  if (p && s) return `${p}${newline}${newline}${s}`;
  if (p) {
    const separator = trailingNewlines(after);
    return p + (separator.length === newline.length ? separator : "");
  }
  if (s) return s;
  return after;
}

export function applyAgentGatesSection(body: string, audit: FeatureAudit | undefined): string {
  validateAgentGatesMarkers(body);
  const newline = body.includes("\r\n") ? "\r\n" : "\n";
  const { pair } = markerLines(body);
  const reportableAudit = audit && audit.gates.length > 0 ? audit : undefined;
  if (pair) {
    const rendered = reportableAudit ? `${newline}${renderAgentGates(reportableAudit).replace(/\n/g, newline)}${newline}` : "";
    if (reportableAudit) return body.slice(0, pair.startEnd) + rendered + body.slice(pair.end);
    return removeInsertionSeparators(body.slice(0, pair.start), body.slice(pair.endEnd), newline);
  }
  return reportableAudit ? insert(body, reportableAudit, newline) : body;
}
