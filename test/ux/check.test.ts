import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { check } from "../../src/ux/check.ts";
import { uxPaths } from "../../src/ux/paths.ts";

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function setup(uxMd: string) {
  const root = mkdtempSync(join(tmpdir(), "maestro-ux-"));
  roots.push(root);
  const paths = uxPaths(root, "s");
  mkdirSync(join(paths.mockups, "assets"), { recursive: true });
  writeFileSync(join(paths.mockups, "a.html"), "<html></html>");
  writeFileSync(paths.ux, uxMd);
  return { root, paths };
}

const COMPLETE = `# s
**Status:** Draft
**Review:** s
**Source:** abc; reference screenshots: no

## Flows

some flow

## Screens and states

- Home — mockups/a.html

## Accessibility

notes

## Changes from current app

- added a button

## Revisions

v0: current app
`;

test("a complete doc has no findings", () => {
  const { root } = setup(COMPLETE);
  assert.deepEqual(check(root, "s", { settling: false }), []);
});

test("backtick-wrapped mockups/<file> references also resolve correctly", () => {
  const withBackticks = COMPLETE.replace("- Home — mockups/a.html", "- Home — `mockups/a.html`");
  const { root } = setup(withBackticks);
  assert.deepEqual(check(root, "s", { settling: false }), []);
});

test("a missing section is a finding at line 1", () => {
  const withoutAccessibility = COMPLETE.replace("## Accessibility\n\nnotes\n\n", "");
  const { root } = setup(withoutAccessibility);
  const findings = check(root, "s", { settling: false });
  assert.ok(findings.some((f) => f.line === 1 && /Accessibility/.test(f.message)));
});

test("a mockup named but missing is a finding on its line", () => {
  const withGone = COMPLETE.replace("- Home — mockups/a.html", "- Home — mockups/a.html\n- Lost — mockups/gone.html");
  const { root } = setup(withGone);
  const findings = check(root, "s", { settling: false });
  const lineOfGone = withGone.split("\n").findIndex((l) => l.includes("gone.html")) + 1;
  assert.ok(findings.some((f) => f.line === lineOfGone && f.message.includes("gone.html")));
  // The bug this guards against: resolving "mockups/<file>" against the mockups/
  // dir again would look for mockups/mockups/gone.html instead of mockups/gone.html.
  assert.ok(!findings.some((f) => f.message.includes("mockups/mockups")));
});

test("a mockup path with .. is a finding and is never treated as existing", () => {
  const { root, paths } = setup(COMPLETE);
  // A file placed just outside mockups/ (a sibling of it) that `mockups/../escape.html`
  // would resolve to, if path traversal were allowed through unchecked.
  writeFileSync(join(paths.dir, "escape.html"), "<html>escaped</html>");
  const withEscape = COMPLETE.replace("- Home — mockups/a.html", "- Home — mockups/a.html\n- Escape — mockups/../escape.html");
  const rootForEscape = root; // same root, rewritten ux.md below
  writeFileSync(paths.ux, withEscape);
  const findings = check(rootForEscape, "s", { settling: false });
  const lineOfEscape = withEscape.split("\n").findIndex((l) => l.includes("../escape.html")) + 1;
  assert.ok(findings.some((f) => f.line === lineOfEscape && f.message.includes("bad mockup path")));
});

test("settling with Changes from current app left as none is a finding", () => {
  const withNone = COMPLETE.replace("- added a button", "none");
  const { root } = setup(withNone);
  const findings = check(root, "s", { settling: true });
  assert.equal(findings.length, 1);
});

test("Changes from current app left as none is fine when not settling", () => {
  const withNone = COMPLETE.replace("- added a button", "none");
  const { root } = setup(withNone);
  assert.deepEqual(check(root, "s", { settling: false }), []);
});
