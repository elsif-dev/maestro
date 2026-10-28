import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { BudgetSource, BudgetWindow } from "../source.ts";

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : undefined;
}

function clamp01(n: number): number {
  return Math.min(Math.max(n, 0), 1);
}

function nameForMinutes(mins: number): string {
  if (mins === 300) return "5h";
  if (mins === 10080) return "7d";
  return `${mins}m`;
}

function dayDir(codexHome: string, ms: number): string {
  const d = new Date(ms);
  const y = String(d.getFullYear());
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return join(codexHome, "sessions", y, m, day);
}

/** The attempt's launch-date directory and its neighbors either side, in local time (codex names dirs in local time). */
function candidateDayDirs(codexHome: string, launchedAt: number): string[] {
  const dayMs = 24 * 60 * 60 * 1000;
  return [-1, 0, 1].map((delta) => dayDir(codexHome, launchedAt + delta * dayMs));
}

function matchesIn(dir: string, suffix: string, out: { path: string; mtime: number }[]): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.isFile() && e.name.startsWith("rollout-") && e.name.endsWith(suffix)) {
      const p = join(dir, e.name);
      try {
        out.push({ path: p, mtime: statSync(p).mtimeMs });
      } catch { /* skip unreadable file */ }
    }
  }
}

function walkMatches(dir: string, suffix: string, out: { path: string; mtime: number }[]): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walkMatches(p, suffix, out);
    else if (e.isFile() && e.name.startsWith("rollout-") && e.name.endsWith(suffix)) {
      try {
        out.push({ path: p, mtime: statSync(p).mtimeMs });
      } catch { /* skip unreadable file */ }
    }
  }
}

/**
 * Finds the rollout file for `sessionId` under `codexHome`, preferring the most recently modified match.
 * Checks only the attempt's launch-date directory (and its neighbors either side) first, since a real
 * codexHome can hold thousands of rollout files; falls back to a full walk of `sessions/` when that misses.
 */
function findRolloutFile(codexHome: string, sessionId: string, launchedAt: number | undefined): string | undefined {
  const suffix = `-${sessionId}.jsonl`;
  const narrow: { path: string; mtime: number }[] = [];
  if (launchedAt !== undefined) {
    for (const dir of candidateDayDirs(codexHome, launchedAt)) matchesIn(dir, suffix, narrow);
  }
  const matches = narrow.length > 0 ? narrow : (() => {
    const all: { path: string; mtime: number }[] = [];
    walkMatches(join(codexHome, "sessions"), suffix, all);
    return all;
  })();
  if (matches.length === 0) return undefined;
  matches.sort((a, b) => b.mtime - a.mtime);
  return matches[0]!.path;
}

function parseLine(line: string): { windows: BudgetWindow[]; timestamp?: string } | null {
  let obj: unknown;
  try {
    obj = JSON.parse(line);
  } catch {
    return null;
  }
  const rec = asRecord(obj);
  if (rec === undefined || rec.type !== "event_msg") return null;
  const payload = asRecord(rec.payload);
  if (payload === undefined || payload.type !== "token_count") return null;
  const limits = asRecord(payload.rate_limits);
  if (limits === undefined) return null;
  const windows: BudgetWindow[] = [];
  for (const key of ["primary", "secondary"] as const) {
    const w = asRecord(limits[key]);
    if (w === undefined) continue;
    const usedPercent = w.used_percent;
    const minutes = w.window_minutes;
    const resetsAt = w.resets_at;
    if (typeof usedPercent !== "number" || !Number.isFinite(usedPercent)) continue;
    if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0) continue;
    if (typeof resetsAt !== "number" || !Number.isFinite(resetsAt) || resetsAt <= 0) continue;
    windows.push({ name: nameForMinutes(minutes), usedPct: clamp01(usedPercent / 100), resetsAt: resetsAt * 1000 });
  }
  if (windows.length === 0) return null;
  return { windows, timestamp: typeof rec.timestamp === "string" ? rec.timestamp : undefined };
}

export const codex: BudgetSource = {
  runtime: "codex",
  async capture(store, _env, codexHome, now) {
    if (codexHome === undefined) return null;
    for (const attempt of store.budget.concludedAttempts("codex", 20)) {
      if (attempt.session_id === undefined) continue;
      const file = findRolloutFile(codexHome, attempt.session_id, attempt.launched_at);
      if (file === undefined) continue;
      let text: string;
      try {
        text = readFileSync(file, "utf8");
      } catch {
        continue;
      }
      const lines = text.split("\n");
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i]!.trim();
        if (line === "") continue;
        const parsed = parseLine(line);
        if (parsed !== null) {
          const parsedAt = parsed.timestamp === undefined ? NaN : Date.parse(parsed.timestamp);
          const at = Number.isFinite(parsedAt) ? parsedAt : (attempt.ended_at ?? now);
          return { runtime: "codex", source: "cli", at, windows: parsed.windows };
        }
      }
    }
    return null;
  },
};
