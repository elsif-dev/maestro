import type { TuneRow } from "./tune.ts";

export function tuneTable(result: { runtimes: TuneRow[]; excluded: string[] }, now: number): string {
  const f = (value: string, width: number) => value.padEnd(width);
  const n = (value: string, width: number) => value.padStart(width);
  const pct = (value: number | null) => value === null ? "—" : `${(value * 100).toFixed(1)}%`;
  const reset = (at: number | null | undefined) => {
    if (at === undefined) return "—";
    if (at === null) return "rolling";
    const hours = Math.max(0, (at - now) / 3_600_000);
    return hours >= 48 ? `${(hours / 24).toFixed(1)}d` : `${hours.toFixed(1)}h`;
  };
  const lines = [
    `  ${f("runtime", 14)} ${f("source", 14)} ${f("window", 8)} ${n("used", 8)} ${n("resets in", 11)} ${n("R %/day", 10)} ${n("current share", 14)} ${n("new share", 11)}`,
    ...result.runtimes.map((row) =>
      `  ${f(row.runtime, 14)} ${f(row.source, 14)} ${f(row.window ?? "—", 8)} ${n(row.usedPct === undefined ? "—" : pct(row.usedPct), 8)} ${n(reset(row.resetsAt), 11)} ${n(row.window === undefined ? "—" : pct(row.ratePerDay!), 10)} ${n(pct(row.currentShare), 14)} ${n(pct(row.newShare), 11)}`),
  ];
  if (result.excluded.length) lines.push("", `Excluded: ${result.excluded.join(", ")}`);
  if (result.runtimes.some((row) => row.source === "none" || row.source === "stale")) lines.push("Unmeasured runtimes remain in load order; proposed share is unavailable.");
  return lines.join("\n");
}
