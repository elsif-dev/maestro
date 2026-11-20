import type { AuditEscalation, AuditGate, AuditRound, FeatureAudit } from "../feature/gate-audit-events.ts";

const GATE_ORDER = ["hld", "qa-plan", "plan"] as const;

/** Flatten line breaks, then escape Markdown controls. Leave - . ! { } alone. */
function escapeText(value: string): string {
  return value.replace(/[\r\n]+/g, " ").replace(/[\\`*_[\]()#<>|]/g, (ch) => `\\${ch}`);
}

function roundLine(round: AuditRound): string {
  // A failed round has no critic evidence, so it never gains a same-runtime mark.
  const mark = round.verdict !== "failed" && typeof round.same_runtime === "boolean"
    ? `; same runtime: ${round.same_runtime ? "yes" : "no"}`
    : "";
  return `- Round ${round.round_number}: ${round.verdict}${mark}.`;
}

function renderRound(round: AuditRound): string[] {
  const lines = [roundLine(round)];
  for (const finding of round.findings) {
    const text = escapeText(finding.text);
    // Reason codes such as untestable_plan stay literal. Flattening keeps the label on one line.
    const reason = (finding.reason ?? "").replace(/[\r\n]+/g, " ");
    lines.push(finding.blocking
      ? `  - Blocking finding (${reason}): ${text}`
      : `  - Finding (non-blocking): ${text}`);
  }
  if (round.verdict !== "failed" && round.strongest_objection !== undefined) {
    lines.push(`  - Strongest objection: ${escapeText(round.strongest_objection)}`);
  }
  if (round.verdict === "failed" && round.failure_reason !== undefined) {
    lines.push(`  - Failure reason: ${escapeText(round.failure_reason)}`);
  }
  return lines;
}

function renderEscalation(escalation: AuditEscalation): string[] {
  const lines = [
    `- Escalation: author position: ${escapeText(escalation.author_position)}; critic position: ${escapeText(escalation.critic_position)}`,
  ];
  for (const finding of escalation.open_blocking_findings) {
    lines.push(`  - Open blocking finding: ${escapeText(finding)}`);
  }
  lines.push(`  - Strongest objection: ${escapeText(escalation.strongest_objection)}`);
  return lines;
}

function renderHuman(gate: AuditGate): string[] {
  const lines: string[] = [];
  if (gate.human_verdict !== undefined) lines.push(`- Human verdict: ${gate.human_verdict}`);
  if (gate.human_reason !== undefined) lines.push(`- Human reason: ${escapeText(gate.human_reason)}`);
  if (gate.human_path === true) lines.push("- Human path: yes");
  return lines;
}

function renderGate(gate: AuditGate): string[] {
  const lines = [`#### ${gate.stage} \u2014 ${gate.verdict}`];
  for (const round of gate.rounds) lines.push(...renderRound(round));
  if (gate.escalation) lines.push(...renderEscalation(gate.escalation));
  lines.push(...renderHuman(gate));
  return lines;
}

function renderFeature(audit: FeatureAudit): string[] {
  const lines = [`### ${escapeText(audit.feature_key)}`, ""];
  const gates = [...audit.gates].sort((left, right) => GATE_ORDER.indexOf(left.stage) - GATE_ORDER.indexOf(right.stage));
  gates.forEach((gate, index) => {
    if (index > 0) lines.push("");
    lines.push(...renderGate(gate));
  });
  return lines;
}

/** Lines for `## Plan-gate audits`, or none when there is nothing to report. */
export function renderPlanGateAudits(audits: readonly FeatureAudit[]): string[] {
  const reportable = audits.filter((audit) => audit.gates.length > 0);
  if (reportable.length === 0) return [];
  const lines = ["## Plan-gate audits", ""];
  reportable.forEach((audit, index) => {
    if (index > 0) lines.push("");
    lines.push(...renderFeature(audit));
  });
  return lines;
}
