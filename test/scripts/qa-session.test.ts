import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { tempDir } from "../helpers/tmp.ts";

const dir = tempDir("maestro-qa-session-test-");
after(() => rmSync(dir, { recursive: true, force: true }));
const script = fileURLToPath(new URL("../../scripts/qa-session.ts", import.meta.url));
function step(name: string): string {
  return execFileSync(process.execPath, [script, "--dir", dir, "--step", name], { encoding: "utf8" });
}

test("in-process session sign-off runs by steps and resets cleanly", () => {
  for (let pass = 0; pass < 2; pass++) {
    const kickoff = step("kickoff");
    assert.match(kickoff, /pick up where you left off/i);
    assert.match(kickoff, /queue driver resumed/i);
    assert.match(kickoff, /"reason": "unknown"/);
    const prepare = step("prepare");
    assert.match(prepare, /"prepareSeq": 1/);
    const dirty = join(dir, ".maestro", "worktrees", "feat-qa-dirty", "reviewer-note.txt");
    writeFileSync(dirty, `reviewer change ${pass}\n`);
    const finalize = step("finalize");
    assert.match(finalize, /wip: wrapup/);
    assert.match(finalize, /queue driver stopped/i);
    assert.match(finalize, /"serve":"done","workspace":"done"/);
    assert.equal(existsSync(join(dir, ".maestro", "worktrees", "feat-qa-live")), false);
    const summary = step("summary");
    assert.match(summary, /# Session summary/);
    assert.match(summary, /Already merged scratch PR/);
    assert.match(summary, /digest/i);
    const doc = summary.match(/"docPath": "([^"]+\.md)"/)?.[1];
    assert.ok(doc);
    assert.match(readFileSync(doc, "utf8"), /#131 Session sign-off/);
  }
});
