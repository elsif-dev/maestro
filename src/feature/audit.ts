import type { Store } from "../store/store.ts";
import type { AuditGate, FeatureAudit } from "./gate-audit-events.ts";
import { assertAuditRoundOutcomes, normalizeGateEvents } from "./gate-audit-events.ts";
import type { FeatureRef } from "./ref.ts";

const GATE_DOCS: ReadonlyArray<{ stage: AuditGate["stage"]; file: string }> = [
  { stage: "hld", file: "architecture.md" },
  { stage: "qa-plan", file: "qa-plan.md" },
  { stage: "plan", file: "plan.md" },
];

/** Read-only projection of reportable F2 events for a feature's three plan gates. */
export function featureAudit(store: Store, ref: FeatureRef): FeatureAudit | undefined {
  if (ref.kind !== "feature" || !ref.folder) return undefined;

  const gates: AuditGate[] = [];
  for (const { stage, file } of GATE_DOCS) {
    const path = `${ref.folder}/${file}`;
    const events = store.gateEvents.forGate(ref.key, stage, path);
    assertAuditRoundOutcomes(events);
    const normalized = normalizeGateEvents(events);
    if (!normalized.reportable) continue;
    gates.push({
      stage,
      path,
      rounds: normalized.rounds,
      ...(normalized.escalation ? { escalation: normalized.escalation } : {}),
      verdict: normalized.verdict,
      ...(normalized.humanVerdict ? { human_verdict: normalized.humanVerdict } : {}),
      ...(normalized.humanReason !== undefined ? { human_reason: normalized.humanReason } : {}),
      ...(normalized.preOptInVerdict ? {
        source: normalized.preOptInVerdict.source,
        path_reason: normalized.preOptInVerdict.path_reason,
        revision_hash: normalized.preOptInVerdict.revision_hash,
        ready_at: normalized.preOptInVerdict.ready_at,
        opted_in_at: normalized.preOptInVerdict.opted_in_at,
      } : {}),
      ...(normalized.humanPath ? { human_path: true as const } : {}),
    });
  }

  return gates.length ? { feature_key: ref.key, gates } : undefined;
}
