import type { DocType } from "./doc.ts";

export const FEATURE_STAGES = ["design", "ux", "hld", "qa-plan", "plan", "build", "verify", "finish"] as const;
export const PRD_STAGES = ["discover", "draft", "review", "backlog", "merge"] as const;
export type FeatureStage = (typeof FEATURE_STAGES)[number];
export type PrdStage = (typeof PRD_STAGES)[number];
export const STAGE_LABELS = ["stage:design", "stage:ux", "stage:hld", "stage:qa-plan", "stage:plan", "stage:build", "stage:verify", "stage:done"] as const;

export function stageLabel(s: FeatureStage | "done"): string {
  if (s === "finish") return "stage:verify";
  if (s === "done") return "stage:done";
  return `stage:${s}`;
}

export function approvalMessage(type: DocType, key: string): string {
  return `${type}: approve ${key}`;
}
