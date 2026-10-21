import { existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadConfig } from "../config/load.ts";
import { VERSION } from "../version.ts";
import { checkFile, type Report } from "./check.ts";
import { factsFor } from "./facts.ts";

export function configureCheckWithMain(cwd: string): { report: Report; main: string } {
  const cfg = loadConfig(cwd);
  return { report: checkFile(cfg.mainCheckout, factsFor(cfg, VERSION)), main: cfg.mainCheckout };
}

export function configureCheck(cwd: string): Report { return configureCheckWithMain(cwd).report; }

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
  const changes = report.missing.length ? ` (${report.missing.length} new rules${report.stamp ? ` since ${report.stamp.v}` : ""})` : "";
  const conflicts = report.conflicts.length ? `, ${report.conflicts.length} conflict${report.conflicts.length === 1 ? "" : "s"}` : "";
  return `Maestro: ${report.file} block is ${report.block}${changes}${conflicts} — run /maestro:configure.`;
}
