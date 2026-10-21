import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { relative } from "node:path";
import { check } from "./check.ts";
import { UxError, uxPaths } from "./paths.ts";

function git(root: string, env: Record<string, string>, ...args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { env, encoding: "utf8" }).trim();
}

export function settle(root: string, slug: string, o: { env: Record<string, string> }): { commit: string } {
  const findings = check(root, slug, { settling: true });
  if (findings.length > 0) throw new UxError(findings.map((f) => `${f.path}:${f.line}: ${f.message}`).join("\n"));

  const paths = uxPaths(root, slug);
  const text = readFileSync(paths.ux, "utf8").replace(/^\*\*Status:\*\*.*$/m, "**Status:** Approved");
  writeFileSync(paths.ux, text);

  const uxRel = relative(root, paths.ux);
  const mockupsRel = relative(root, paths.mockups);
  git(root, o.env, "add", "--", uxRel, mockupsRel);
  git(root, o.env, "commit", "--only", "-m", `ux: approve ${slug}`, "--", uxRel, mockupsRel);
  return { commit: git(root, o.env, "rev-parse", "HEAD") };
}
