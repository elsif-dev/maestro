import { existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadConfig } from "../config/load.ts";
import { VERSION } from "../version.ts";
import { checkFile, type Report } from "./check.ts";
import { factsFor } from "./facts.ts";

export function configureCheck(cwd: string): Report {
  const cfg = loadConfig(cwd);
  return checkFile(cfg.mainCheckout, factsFor(cfg, VERSION));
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
