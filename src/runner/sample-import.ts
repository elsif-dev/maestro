import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { Attempt, CommandSampleKind, CommandSampleMethod, Run, Store } from "../store/store.ts";
import { sampleArtifactPath } from "../dispatch/prepare.ts";

type PrefixEntry = { kind: CommandSampleKind; command: string };
const kinds = new Set<CommandSampleKind>(["setup", "prepare", "test"]);
const methods = new Set<CommandSampleMethod>(["linux-proc", "darwin-ps"]);
const normalize = (command: string): string => command.trim().replace(/\s+/g, " ");

function prefix(path: string): PrefixEntry[] | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!Array.isArray(value)) return undefined;
    const result: PrefixEntry[] = [];
    for (const item of value) {
      if (!item || typeof item !== "object" || !("kind" in item) || !("command" in item) ||
        !kinds.has(item.kind as CommandSampleKind) || typeof item.command !== "string") return undefined;
      result.push({ kind: item.kind as CommandSampleKind, command: item.command });
    }
    return result;
  } catch { return undefined; }
}

/** Imports complete attempt-local measurements. Every validation/store error is retryable and ignored. */
export function importAttemptSamples(store: Store, run: Run, attempt: Attempt): void {
  if (!isAbsolute(attempt.log_path) || !attempt.log_path.endsWith(".jsonl")) return;
  const directory = dirname(resolve(attempt.log_path));
  let realDirectory: string;
  try { realDirectory = realpathSync(directory); } catch { return; }
  const isAttemptFile = (path: string): boolean => {
    try {
      const stat = lstatSync(path);
      if (stat.isSymbolicLink() || !stat.isFile()) return false;
      const realFile = realpathSync(path);
      const fromDirectory = relative(realDirectory, realFile);
      return fromDirectory !== ".." && !fromDirectory.startsWith(`..${sep}`) && !isAbsolute(fromDirectory);
    } catch { return false; }
  };
  const stem = attempt.log_path.replace(/\.jsonl$/, "");
  const prefixPath = `${stem}.prefix.json`;
  if (!isAttemptFile(prefixPath)) return;
  const entries = prefix(prefixPath);
  if (!entries) return;
  for (let index = 0; index < entries.length; index += 1) {
    try {
      const path = sampleArtifactPath(attempt.log_path, index);
      if (!isAttemptFile(path)) continue;
      const value: unknown = JSON.parse(readFileSync(path, "utf8"));
      if (!value || typeof value !== "object") continue;
      const a = value as Record<string, unknown>;
      const entry = entries[index]!;
      if (a.version !== 1 || a.complete !== true || a.run_id !== run.id || a.attempt_n !== attempt.n || a.checkout !== run.checkout ||
        a.command_index !== index || a.kind !== entry.kind || typeof a.command !== "string" || normalize(a.command) !== normalize(entry.command) ||
        !methods.has(a.method as CommandSampleMethod) || !["wall_ms", "cpu_ms", "cpu_ratio", "peak_rss_bytes"].every((key) => typeof a[key] === "number" && Number.isFinite(a[key]) && (a[key] as number) >= 0) ||
        typeof a.started_at !== "number" || !Number.isFinite(a.started_at) || typeof a.ended_at !== "number" || !Number.isFinite(a.ended_at) ||
        (a.exit_code !== null && (typeof a.exit_code !== "number" || !Number.isInteger(a.exit_code))) ||
        (a.exit_signal !== null && typeof a.exit_signal !== "string")) continue;
      store.commandSamples.append({ checkout: run.checkout, kind: entry.kind, command: normalize(entry.command), runId: run.id, attemptN: attempt.n,
        commandIndex: index, startedAt: a.started_at, endedAt: a.ended_at, wallMs: a.wall_ms as number, cpuMs: a.cpu_ms as number,
        cpuRatio: a.cpu_ratio as number, peakRssBytes: a.peak_rss_bytes as number, exitCode: a.exit_code as number | null,
        exitSignal: a.exit_signal as string | null, method: a.method as CommandSampleMethod, cohort: run.cohort ?? "brokered" });
    } catch { /* incomplete files and store contention are retried on the next tick */ }
  }
}
