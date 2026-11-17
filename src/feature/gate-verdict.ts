export type GateFinding = {
  text: string;
  blocking: boolean;
  reason?: string;
};

export type GateVerdict = {
  version: 1;
  findings: GateFinding[];
  strongest_objection: string;
  recommendation: "approve" | "changes_requested";
};

export type ParsedGateVerdict =
  | { complete: true; verdict: GateVerdict }
  | { complete: false; reason: string };

export const GATE_BLOCKING_REASONS = [
  "correctness",
  "missing_requirement",
  "untestable_plan",
  "prd_hld_contradiction",
] as const;

const blockingReasons = new Set<string>(GATE_BLOCKING_REASONS);

/**
 * Parse a version 1 verdict from Report.result. Accept either JSON as the
 * entire result, or the last fenced block explicitly labeled `json`; other
 * prose and code fences are never treated as verdict evidence.
 */
export function parseGateVerdict(reportResult: unknown): ParsedGateVerdict {
  const payload = extractPayload(reportResult);
  if (!payload) return incomplete("missing versioned JSON verdict");

  let value: unknown;
  try {
    value = JSON.parse(payload);
  } catch {
    return incomplete("invalid JSON verdict");
  }
  if (!isRecord(value) || value.version !== 1) return incomplete("unsupported or missing verdict version");
  if (!Array.isArray(value.findings)) return incomplete("missing or invalid findings");
  if (typeof value.strongest_objection !== "string" || !value.strongest_objection.trim())
    return incomplete("missing strongest objection");
  if (value.recommendation !== "approve" && value.recommendation !== "changes_requested")
    return incomplete("missing or invalid recommendation");

  const findings: GateFinding[] = [];
  let hasEffectiveBlocker = false;
  for (const item of value.findings) {
    if (!isRecord(item) || typeof item.text !== "string" || typeof item.blocking !== "boolean")
      return incomplete("invalid finding");
    if (item.blocking && (typeof item.reason !== "string" || !blockingReasons.has(item.reason)))
      return incomplete("blocking finding has missing or invalid reason");
    if (item.blocking) hasEffectiveBlocker = true;
    findings.push({
      text: item.text,
      blocking: item.blocking,
      ...(typeof item.reason === "string" ? { reason: item.reason } : {}),
    });
  }

  if ((value.recommendation === "approve") === hasEffectiveBlocker)
    return incomplete("recommendation contradicts blocking findings");

  return {
    complete: true,
    verdict: {
      version: 1,
      findings,
      strongest_objection: value.strongest_objection,
      recommendation: value.recommendation,
    },
  };
}

function extractPayload(result: unknown): string | undefined {
  if (typeof result !== "string") return undefined;
  const whole = result.trim();
  if (whole.startsWith("{") && whole.endsWith("}")) return whole;

  const fences = [...result.matchAll(/```json\s*\r?\n([\s\S]*?)\r?\n```/gi)];
  return fences.at(-1)?.[1]?.trim();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function incomplete(reason: string): ParsedGateVerdict {
  return { complete: false, reason };
}
