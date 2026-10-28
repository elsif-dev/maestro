import { readFileSync } from "node:fs";
import type { BudgetSource, BudgetWindow } from "../source.ts";

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : undefined;
}

function clamp01(n: number): number {
  return Math.min(Math.max(n, 0), 1);
}

function parseLine(line: string): BudgetWindow[] | null {
  let obj: unknown;
  try {
    obj = JSON.parse(line);
  } catch {
    return null;
  }
  const rec = asRecord(obj);
  if (rec === undefined || rec.type !== "rate_limit_event") return null;
  const info = asRecord(rec.rate_limit_info);
  const uw = info === undefined ? undefined : asRecord(info.unifiedWindows);
  if (uw === undefined) return null;
  const windows: BudgetWindow[] = [];
  for (const [key, name] of [["five_hour", "5h"], ["seven_day", "7d"]] as const) {
    const w = asRecord(uw[key]);
    if (w === undefined) continue;
    const usedPct = w.utilization;
    const resetsAt = w.resetsAt;
    if (typeof usedPct !== "number" || !Number.isFinite(usedPct)) continue;
    if (typeof resetsAt !== "number" || !Number.isFinite(resetsAt) || resetsAt <= 0) continue;
    windows.push({ name, usedPct: clamp01(usedPct), resetsAt: resetsAt * 1000 });
  }
  return windows.length > 0 ? windows : null;
}

export const claude: BudgetSource = {
  runtime: "claude",
  async capture(store, _env, _codexHome, now) {
    for (const attempt of store.budget.concludedAttempts("claude", 20)) {
      let text: string;
      try {
        text = readFileSync(attempt.log_path, "utf8");
      } catch {
        continue;
      }
      const lines = text.split("\n");
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i]!.trim();
        if (line === "") continue;
        const windows = parseLine(line);
        if (windows !== null) return { runtime: "claude", source: "cli", at: attempt.ended_at ?? now, windows };
      }
    }
    return null;
  },
};
