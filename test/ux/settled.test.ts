import assert from "node:assert/strict";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { uxPaths } from "../../src/ux/paths.ts";
import { tempDir } from "../helpers/tmp.ts";

const roots: string[] = [];
after(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

const doc = (status = "Approved") => `# review\n**Status:** ${status}\n**Review:** s\n**Source:** abc; reference screenshots: no\n\n## Flows\n\nflow\n\n## Screens and states\n\n- Home — mockups/a.html\n\n## Accessibility\n\nnotes\n\n## Changes from current app\n\nchange\n\n## Revisions\n\nv0: initial\n`;
function fixture(status = "Approved") {
  const root = tempDir("maestro-settled-"); roots.push(root);
  const paths = uxPaths(root, "s"); mkdirSync(paths.mockups, { recursive: true });
  writeFileSync(paths.ux, doc(status)); writeFileSync(join(paths.mockups, "a.html"), "a");
  return { root, paths };
}
async function review(root: string, slug = "s") {
  const mod = await import("../../src/ux/settled.ts");
  return mod.checkReview(root, slug);
}

test("approved review classifies sorted added, changed, and removed nested renderables with stable findings", async () => {
  const { root, paths } = fixture();
  const helper = await import("../../src/ux/renderables.ts");
  const baseline = helper.hashRenderables(paths.mockups);
  writeFileSync(join(paths.dir, "settled.json"), `${JSON.stringify(baseline)}\n`);
  writeFileSync(join(paths.mockups, "a.html"), "changed");
  mkdirSync(join(paths.mockups, "nested")); writeFileSync(join(paths.mockups, "nested", "new.txt"), "new");
  writeFileSync(join(paths.mockups, "z.ansi"), "z");
  const result = await review(root);
  assert.equal(result.settled, "changed");
  assert.deepEqual(result.findings.map((f: { message: string }) => f.message).filter((m: string) => m.startsWith("review changed:")), [
    "review changed: changed mockups/a.html", "review changed: added mockups/nested/new.txt", "review changed: added mockups/z.ansi",
  ]);
});

test("approved legacy reviews are unhashed and byte-only or missing files reopen review", async () => {
  const { root, paths } = fixture();
  assert.equal((await review(root)).settled, "unhashed");
  const helper = await import("../../src/ux/renderables.ts");
  writeFileSync(join(paths.mockups, "b.html"), "b");
  const baseline = helper.hashRenderables(paths.mockups);
  writeFileSync(join(paths.dir, "settled.json"), `${JSON.stringify(baseline)}\n`);
  writeFileSync(join(paths.mockups, "a.html"), "different byte");
  assert.equal((await review(root)).findings[0]?.message, "review changed: changed mockups/a.html");
  rmSync(join(paths.mockups, "a.html"));
  const result = await review(root);
  assert.equal(result.settled, "changed");
  assert.equal(result.findings[0]?.message, "review changed: removed mockups/a.html");
});

test("settled review with an empty live renderable tree is invalid, not all-removed drift", async () => {
  const { root, paths } = fixture();
  const helper = await import("../../src/ux/renderables.ts");
  writeFileSync(join(paths.dir, "settled.json"), `${JSON.stringify(helper.hashRenderables(paths.mockups))}\n`);
  rmSync(join(paths.mockups, "a.html"));
  const result = await review(root);
  assert.equal(result.settled, "invalid");
  assert.ok(result.findings.some((f: { path: string; message: string }) => f.path === ".maestro/docs/ux/s/mockups" && f.message === "invalid renderable tree: no renderable mockups"));
});

test("a digest mismatch without a per-file difference is an invalid settlement record", async () => {
  const { root, paths } = fixture();
  const helper = await import("../../src/ux/renderables.ts");
  const baseline = helper.hashRenderables(paths.mockups);
  writeFileSync(join(paths.dir, "settled.json"), `${JSON.stringify({ ...baseline, digest: "0".repeat(64) })}\n`);
  const result = await review(root);
  assert.equal(result.settled, "invalid");
  assert.equal(result.findings[0]?.path, ".maestro/docs/ux/s/settled.json");
  assert.equal(result.findings[0]?.line, 1);
});

test("an index-only edit does not change the renderable settlement", async () => {
  const { root, paths } = fixture();
  const helper = await import("../../src/ux/renderables.ts");
  writeFileSync(join(paths.dir, "settled.json"), `${JSON.stringify(helper.hashRenderables(paths.mockups))}\n`);
  writeFileSync(paths.ux, `${doc()}\nindex text changed\n`);
  const result = await review(root);
  assert.equal(result.settled, "settled");
  assert.ok(result.findings.every((finding: { message: string }) => !finding.message.startsWith("review changed:")));
});

test("Draft ignores stale manifests; unknown status is invalid", async () => {
  const { root, paths } = fixture("Draft");
  writeFileSync(join(paths.dir, "settled.json"), "stale garbage");
  assert.equal((await review(root)).settled, "draft");
  writeFileSync(paths.ux, doc("Waiting"));
  const result = await review(root);
  assert.equal(result.settled, "invalid");
  assert.ok(result.findings.some((f: { message: string }) => /status/i.test(f.message)));
});

test("Draft with a broken renderable tree stays draft and reports a mockups finding", async () => {
  for (const kind of ["missing", "empty", "nested-symlink"]) {
    const { root, paths } = fixture("Draft");
    if (kind === "missing") rmSync(paths.mockups, { recursive: true, force: true });
    if (kind === "empty") rmSync(join(paths.mockups, "a.html"));
    if (kind === "nested-symlink") {
      const outside = tempDir("maestro-nested-mockups-"); roots.push(outside);
      mkdirSync(join(paths.mockups, "nested"));
      symlinkSync(outside, join(paths.mockups, "nested", "linked"));
    }
    const result = await review(root);
    assert.equal(result.settled, "draft", kind);
    assert.ok(
      result.findings.some((f: { path: string; line: number; message: string }) =>
        f.path === ".maestro/docs/ux/s/mockups" && f.line === 1 && f.message.startsWith("invalid renderable tree:")),
      `${kind}: ${JSON.stringify(result.findings)}`,
    );
  }
});

test("a clean Draft has no renderable-tree finding", async () => {
  const { root } = fixture("Draft");
  const result = await review(root);
  assert.equal(result.settled, "draft");
  assert.equal(result.findings.some((f: { message: string }) => f.message.startsWith("invalid renderable tree:")), false, JSON.stringify(result.findings));
});

test("malformed, duplicate, unsorted, inconsistent, unreadable, and symlinked records fail closed", async () => {
  const { root, paths } = fixture();
  for (const record of ["{", JSON.stringify({ digest: "0".repeat(64), files: [] }), JSON.stringify({ digest: "0".repeat(64), files: [{ path: "z.html", sha256: "0".repeat(64) }, { path: "a.html", sha256: "0".repeat(64) }] }), JSON.stringify({ digest: "0".repeat(64), files: [{ path: "a.html", sha256: "0".repeat(64) }, { path: "a.html", sha256: "0".repeat(64) }] })]) {
    writeFileSync(join(paths.dir, "settled.json"), record);
    const result = await review(root);
    assert.equal(result.settled, "invalid");
    assert.equal(result.findings[0]?.path, ".maestro/docs/ux/s/settled.json");
    assert.equal(result.findings[0]?.line, 1);
  }
  const outside = tempDir("maestro-manifest-"); roots.push(outside); writeFileSync(join(outside, "record"), "{}");
  rmSync(join(paths.dir, "settled.json")); symlinkSync(join(outside, "record"), join(paths.dir, "settled.json"));
  assert.equal((await review(root)).settled, "invalid");
});

test("a dangling settled.json symlink is invalid, not unhashed", async () => {
  const { root, paths } = fixture();
  const gone = join(tempDir("maestro-dangling-"), "record");
  symlinkSync(gone, join(paths.dir, "settled.json"));
  const result = await review(root);
  assert.equal(result.settled, "invalid");
  assert.ok(result.findings.some((f: { path: string; message: string }) => f.path === ".maestro/docs/ux/s/settled.json" && /symlink/.test(f.message)));
});

test("missing, empty, and symlinked mockup trees are invalid", async () => {
  for (const kind of ["missing", "empty", "symlink"]) {
    const { root, paths } = fixture();
    if (kind === "missing" || kind === "symlink") rmSync(paths.mockups, { recursive: true, force: true });
    if (kind === "symlink") { const outside = tempDir("maestro-mockups-"); roots.push(outside); symlinkSync(outside, paths.mockups); }
    if (kind === "empty") rmSync(join(paths.mockups, "a.html"));
    assert.equal((await review(root)).settled, "invalid");
  }
});
