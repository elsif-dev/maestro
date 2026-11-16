import assert from "node:assert/strict";
import { mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { check } from "../../src/ux/check.ts";
import { UxError, uxPaths } from "../../src/ux/paths.ts";
import { tempDir } from "../helpers/tmp.ts";

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function setup(uxMd: string) {
  const root = tempDir("maestro-ux-");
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

test("F9 S8 named ANSI screen resolves; uppercase extensions fail as non-renderable", () => {
  const { root, paths } = setup(COMPLETE.replace("- Home — mockups/a.html", "- Colour — mockups/colour.ansi"));
  writeFileSync(join(paths.mockups, "colour.ansi"), "\x1b[31mred");
  assert.deepEqual(check(root, "s", { settling: false }), []);
  const uppercase = setup(COMPLETE.replace("- Home — mockups/a.html", "- Home — mockups/a.html\n- Colour — mockups/Colour.ANSI"));
  writeFileSync(join(uppercase.paths.mockups, "colour.ansi"), "red");
  assert.ok(check(uppercase.root, "s", { settling: false }).some((finding) =>
    finding.path === "mockups/Colour.ANSI" && finding.message.includes("not renderable")));
});

test("F9 S8 named text screen resolves", () => {
  const { root, paths } = setup(COMPLETE.replace("- Home — mockups/a.html", "- Plain — mockups/plain.txt"));
  writeFileSync(join(paths.mockups, "plain.txt"), "plain");
  assert.deepEqual(check(root, "s", { settling: false }), []);
});

test("F9 S8 missing ANSI screen is reported", () => {
  const { root } = setup(COMPLETE.replace("- Home — mockups/a.html", "- Home — mockups/a.html\n- Lost — mockups/missing.ansi"));
  assert.ok(check(root, "s", { settling: false }).some((finding) => finding.message === "mockups/missing.ansi does not exist"));
});

test('F10 S12 UX check names missing, escaping, absolute, symlinked, and non-renderable index refs', () => {
  const source = COMPLETE.replace('mockups/a.html', 'mockups/a.html\n- Missing — `mockups/missing.html`\n- Escape — `mockups/../escape.html`\n- Absolute — `mockups//tmp/escape.html`\n- Symlink — `mockups/link.html`\n- Asset — `mockups/logo.png`');
  const { root, paths } = setup(source);
  const outside = tempDir('maestro-ux-index-outside-');
  roots.push(outside);
  writeFileSync(join(outside, 'secret.html'), 'secret');
  symlinkSync(join(outside, 'secret.html'), join(paths.mockups, 'link.html'));
  const findings = check(root, 's', { settling: false });
  for (const bad of ['mockups/missing.html', 'mockups/../escape.html', 'mockups//tmp/escape.html', 'mockups/link.html', 'mockups/logo.png']) {
    assert.ok(findings.some((finding) => finding.path === bad || finding.message.includes(bad)), `expected finding for ${bad}`);
  }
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

test("index validation names missing, escaping, and unsupported mockup references", () => {
  const listed = COMPLETE.replace("- Home — mockups/a.html", "- Home — mockups/gone.html\n- Escape — mockups/../outside.html\n- Asset — mockups/style.css");
  const { root, paths } = setup(listed);
  writeFileSync(join(paths.dir, "outside.html"), "outside");
  writeFileSync(join(paths.mockups, "style.css"), "asset");
  const findings = check(root, "s", { settling: false });
  for (const path of ["mockups/gone.html", "mockups/../outside.html", "mockups/style.css"]) {
    assert.ok(findings.some((finding) => finding.message.includes(path)), `missing named finding for ${path}`);
  }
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

test("a symlinked ux.md is a finding at line 1, not read through", () => {
  const { root, paths } = setup(COMPLETE);
  const outside = tempDir("maestro-ux-outside-");
  roots.push(outside);
  writeFileSync(join(outside, "other.md"), "not the real ux.md");
  rmSync(paths.ux);
  symlinkSync(join(outside, "other.md"), paths.ux);
  const findings = check(root, "s", { settling: false });
  assert.equal(findings.length, 1);
  assert.equal(findings[0]?.line, 1);
  assert.equal(findings[0]?.message, "ux.md is a symlink");
});

test("a referenced mockup that is a symlink is a finding, not treated as existing", () => {
  const { root, paths } = setup(COMPLETE);
  const outside = tempDir("maestro-ux-outside-");
  roots.push(outside);
  writeFileSync(join(outside, "evil.html"), "<html>evil</html>");
  rmSync(join(paths.mockups, "a.html"));
  symlinkSync(join(outside, "evil.html"), join(paths.mockups, "a.html"));
  const findings = check(root, "s", { settling: false });
  assert.ok(findings.some((f) => f.message === "mockup is a symlink: mockups/a.html"));
  assert.ok(!findings.some((f) => f.message.includes("does not exist")));
});

test("a referenced mockup under a symlinked subdirectory is a finding", () => {
  const { root, paths } = setup(COMPLETE.replace("- Home — mockups/a.html", "- Home — mockups/sub/a.html"));
  const outside = tempDir("maestro-ux-outside-");
  roots.push(outside);
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "a.html"), "<html>evil</html>");
  symlinkSync(outside, join(paths.mockups, "sub"));
  const findings = check(root, "s", { settling: false });
  assert.ok(findings.some((f) => f.message === "mockup is a symlink: mockups/sub/a.html"));
});

test("a symlinked mockups/ dir is a single finding at line 1, not read through", () => {
  const { root, paths } = setup(COMPLETE);
  const outside = tempDir("maestro-ux-outside-");
  roots.push(outside);
  writeFileSync(join(outside, "a.html"), "<html>evil</html>");
  rmSync(paths.mockups, { recursive: true, force: true });
  symlinkSync(outside, paths.mockups);
  const findings = check(root, "s", { settling: false });
  assert.equal(findings.length, 1);
  assert.equal(findings[0]?.line, 1);
  assert.equal(findings[0]?.message, "mockups/ is a symlink");
});

test("check refuses when .maestro/docs/ux is symlinked to outside", () => {
  const root = tempDir("maestro-ux-");
  roots.push(root);
  const outside = tempDir("maestro-ux-outside-");
  roots.push(outside);
  writeFileSync(join(outside, "sentinel.txt"), "keep");
  mkdirSync(join(root, ".maestro", "docs"), { recursive: true });
  symlinkSync(outside, join(root, ".maestro", "docs", "ux"));
  assert.throws(() => check(root, "s", { settling: false }), UxError);
});
