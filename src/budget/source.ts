import type { Store } from "../store/store.ts";

export type BudgetWindow = { name: string; usedPct: number; resetsAt: number | null };
export type BudgetSnapshot = { runtime: string; windows: BudgetWindow[]; source: "cli" | "configured"; at: number };
export type BudgetSource = {
  runtime: string;
  capture(store: Store, env: Record<string, string>, codexHome: string | undefined, now: number): Promise<BudgetSnapshot | null>;
};

/** Parses a uniform window name ("5h", "7d", "<n>m") back into hours. */
export function windowHours(name: string): number {
  const m = /^(\d+)([hdm])$/.exec(name);
  if (m === null) throw new Error(`invalid window name ${name}`);
  const n = Number(m[1]);
  if (m[2] === "h") return n;
  if (m[2] === "d") return n * 24;
  return n / 60;
}
