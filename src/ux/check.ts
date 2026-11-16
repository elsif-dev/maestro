import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { assertSafeUxDir, uxPaths } from "./paths.ts";

export type Finding = { path: string; line: number; message: string };

const REQUIRED_SECTIONS = ["Flows", "Screens and states", "Accessibility", "Changes from current app", "Revisions"];
/** Matches a `mockups/<path>` reference in `ux.md` prose, with or without backticks; `<path>` may be nested. Shared with `src/serve/server.ts`'s screen listing so both read the same grammar. */
export const MOCKUP_RE = /`?mockups\/([\w.\-/]+\.(?:html|htm|txt|ansi))`?/g;

/** True when `file`'s path, joined onto `mockupsDir` component by component, passes through a symlink anywhere. A missing component is not a symlink; existsSync's "does not exist" finding covers that case instead. */
function hasSymlinkComponent(mockupsDir: string, file: string): boolean {
  let current = mockupsDir;
  for (const part of file.split("/")) {
    current = join(current, part);
    try {
      if (lstatSync(current).isSymbolicLink()) return true;
    } catch {
      return false;
    }
  }
  return false;
}

export function check(root: string, slug: string, o: { settling: boolean }): Finding[] {
  assertSafeUxDir(root, slug);
  const paths = uxPaths(root, slug);
  const path = relative(root, paths.ux);
  if (lstatSync(paths.ux).isSymbolicLink()) {
    return [{ path, line: 1, message: "ux.md is a symlink" }];
  }
  if (existsSync(paths.mockups) && lstatSync(paths.mockups).isSymbolicLink()) {
    return [{ path, line: 1, message: "mockups/ is a symlink" }];
  }
  const findings: Finding[] = [];
  const lines = readFileSync(paths.ux, "utf8").split("\n");

  if (!lines.some((l) => l.startsWith("**Status:**"))) findings.push({ path, line: 1, message: "missing **Status:** line" });
  if (!lines.some((l) => l === `**Review:** ${slug}`)) findings.push({ path, line: 1, message: `missing **Review:** ${slug} line` });
  if (!lines.some((l) => l.startsWith("**Source:**"))) findings.push({ path, line: 1, message: "missing **Source:** line" });

  const sectionStarts = new Map<string, number>();
  for (let i = 0; i < lines.length; i++) {
    for (const section of REQUIRED_SECTIONS) {
      if (lines[i] === `## ${section}`) sectionStarts.set(section, i);
    }
  }
  for (const section of REQUIRED_SECTIONS) {
    if (!sectionStarts.has(section)) findings.push({ path, line: 1, message: `missing ## ${section} section` });
  }

  const sectionEnd = (start: number): number => {
    let end = lines.length;
    for (const idx of sectionStarts.values()) {
      if (idx > start && idx < end) end = idx;
    }
    return end;
  };

  const screensStart = sectionStarts.get("Screens and states");
  if (screensStart !== undefined) {
    const end = sectionEnd(screensStart);
    let namedCount = 0;
    for (let i = screensStart + 1; i < end; i++) {
      const line = lines[i]!;
      MOCKUP_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = MOCKUP_RE.exec(line))) {
        namedCount++;
        const file = m[1]!;
        if (file.split("/").some((seg) => seg === "." || seg === "..")) {
          findings.push({ path, line: i + 1, message: `bad mockup path: mockups/${file}` });
          continue;
        }
        if (hasSymlinkComponent(paths.mockups, file)) {
          findings.push({ path, line: i + 1, message: `mockup is a symlink: mockups/${file}` });
          continue;
        }
        if (!existsSync(join(paths.mockups, file))) findings.push({ path, line: i + 1, message: `mockups/${file} does not exist` });
      }
    }
    if (namedCount === 0) findings.push({ path, line: screensStart + 1, message: "Screens and states names no mockups" });
  }

  const changesStart = sectionStarts.get("Changes from current app");
  if (o.settling && changesStart !== undefined) {
    const end = sectionEnd(changesStart);
    const body = lines.slice(changesStart + 1, end).join("\n").trim();
    if (body === "none") findings.push({ path, line: changesStart + 1, message: "Changes from current app must not be none when settling" });
  }

  return findings;
}
