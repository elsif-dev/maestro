import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadConfig, mergeQueueDetectionRepo, mergeQueueDetectCachePath, type DetectionCache } from "../config/load.ts";
import { detectMergeQueue } from "./merge-queue-detect.ts";
import { VERSION } from "../version.ts";
import { checkFile, type Report } from "./check.ts";
import { factsFor } from "./facts.ts";

function readDetectionCache(mainCheckout: string): DetectionCache | undefined {
  try {
    const raw = JSON.parse(readFileSync(mergeQueueDetectCachePath(mainCheckout), "utf8")) as Partial<DetectionCache>;
    if (typeof raw.repo === "string" && typeof raw.detected === "boolean" && typeof raw.note === "string" && typeof raw.checked_at === "number") return raw as DetectionCache;
  } catch { /* no cache yet */ }
  return undefined;
}

/** Writes the detection cache via a temp file + rename, so a reader never sees a partial file. */
function writeDetectionCacheAtomic(mainCheckout: string, cache: DetectionCache): void {
  const path = mergeQueueDetectCachePath(mainCheckout);
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  writeFileSync(tmp, JSON.stringify(cache));
  renameSync(tmp, path);
}

/**
 * Stays synchronous end to end so its two call sites (the CLI's `configure check`/`--hook` and
 * the `configure_check` MCP tool) never need to become `await`-shaped.
 *
 * `opts.maxDetectionAgeMs`, when given, skips the `gh` probe entirely and reuses the cache as
 * long as it is for the same repo and younger than that age — only the `--hook` path (run on
 * every session start) passes it; an explicit `configure check`/`configure_check` always probes
 * fresh. A probe that errors (missing/erroring `gh`) leaves the cache untouched and warns that
 * the previous result still applies, rather than being treated as "not detected".
 */
export function configureCheck(cwd: string, env: Record<string, string | undefined>, bin?: string, opts: { maxDetectionAgeMs?: number } = {}): Report {
  const cfg = loadConfig(cwd, env);
  const previous = readDetectionCache(cfg.mainCheckout);
  const repo = mergeQueueDetectionRepo(cfg.issue_tracker, cfg.mainCheckout, env);
  // An explicit override (config.yml/config.local.yml) never counts as "stale": the user chose
  // the value directly, so detection changing underneath it is not news.
  const resolved = cfg.features.find((f) => f.name === "merge_queue");
  const explicit = resolved?.source === "config.yml" || resolved?.source === "config.local.yml";

  const featureWarnings: string[] = [];
  let detectedNow: boolean | undefined;

  if (repo !== undefined) {
    const reuseCache = previous !== undefined && previous.repo === repo &&
      opts.maxDetectionAgeMs !== undefined && Date.now() - previous.checked_at < opts.maxDetectionAgeMs;
    if (reuseCache) {
      detectedNow = previous!.detected;
    } else {
      const probe = detectMergeQueue({ repo, env, bin });
      if (probe.result === "error") {
        featureWarnings.push(previous?.repo === repo
          ? `GitHub merge-queue detection failed (${probe.note}); the previous result still applies.`
          : `GitHub merge-queue detection failed (${probe.note}); there is no cached result for this repo.`);
      } else {
        const detected = probe.result === "detected";
        writeDetectionCacheAtomic(cfg.mainCheckout, { repo, detected, note: detected ? probe.note : "", checked_at: Date.now() });
        detectedNow = detected;
        if (!detected && !explicit && previous?.repo === repo && previous.detected === true) {
          featureWarnings.push(`merge_queue was auto-detected off because GitHub's native merge queue was previously detected on this repo; that is stale now that detection no longer finds it, and merge_queue will resolve back to its default (true).`);
        }
      }
    }
  }

  const cfg2 = loadConfig(cwd, env);
  const report = checkFile(cfg2.mainCheckout, factsFor(cfg2, VERSION));
  if (detectedNow === true && explicit && resolved?.value === true) {
    featureWarnings.push(`features.merge_queue is explicitly enabled while GitHub's native merge queue is also active on this repo (both active); disable one of them.`);
  }
  return { ...report, featureWarnings };
}

export function inMainCheckout(cwd: string, main: string): boolean {
  let dir = cwd;
  while (true) {
    const git = join(dir, ".git");
    if (existsSync(git)) return dir === main && statSync(git).isDirectory();
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

export function hookLine(report: Report): string {
  const details: string[] = [];
  if (report.missing.length) {
    const since = report.stamp?.v ?? (report.block === "legacy" || report.block === "outdated" ? "0.1.0" : undefined);
    details.push(since ? `${report.missing.length} rules added since ${since}` : `${report.missing.length} rules missing`);
  }
  if (report.conflicts.length) details.push(`${report.conflicts.length} conflict${report.conflicts.length === 1 ? "" : "s"}`);
  return `Maestro: ${report.file} block is ${report.block}${details.length ? ` (${details.join(", ")})` : ""} — run /maestro:configure.`;
}
