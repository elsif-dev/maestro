import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { test } from "node:test";
import { loadConfig } from "../../src/config/load.ts";
import { trackerFor, requireTracker } from "../../src/tracker/select.ts";
import { TrackerError } from "../../src/tracker/tracker.ts";
import { BASE, repoWith } from "../config/helpers.ts";
import { fakeGh } from "../helpers/fake-gh.ts";

function fixture(t: { after: (fn: () => void) => void }, origin?: string, issueTracker?: string) {
  const root = repoWith(BASE + (issueTracker ? `issue_tracker: ${issueTracker}\n` : ""));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  if (origin) execFileSync("git", ["-C", root, "remote", "add", "origin", origin]);
  const fake = fakeGh(root);
  const cfg = loadConfig(root);
  const options = { env: { PATH: process.env.PATH ?? "" }, bin: fake.bin };
  return { cfg, fake, options };
}

function expectCode(code: string) {
  return (error: unknown) => {
    assert.ok(error instanceof TrackerError);
    assert.equal(error.code, code);
    return true;
  };
}

test("absent config selects the GitHub origin repository", async t => {
  const { cfg, fake, options } = fixture(t, "git@github.com:o/r.git");
  await assert.rejects(requireTracker(cfg, options).get("#7"), expectCode("not_found"));
  assert.ok(fake.calls().some(call => call.argv.includes("repos/o/r/issues/7")));
});

test("selection reports no repository when origin is absent or not GitHub", t => {
  for (const origin of [undefined, "git@gitlab.com:o/r.git"]) {
    const { cfg, options } = fixture(t, origin);
    assert.throws(() => trackerFor(cfg, options), error => {
      expectCode("no_repo")(error);
      assert.match((error as TrackerError).message, /issue_tracker\.repo/);
      return true;
    });
  }
});

test("explicit repository wins over origin", async t => {
  const { cfg, fake, options } = fixture(t, "git@github.com:o/r.git", "{kind: github, repo: a/b}");
  await assert.rejects(requireTracker(cfg, options).get("#7"), expectCode("not_found"));
  assert.ok(fake.calls().some(call => call.argv.includes("repos/a/b/issues/7")));
});

test("none disables issue tracking", t => {
  const { cfg, options } = fixture(t, "git@github.com:o/r.git", "{kind: none}");
  assert.equal(trackerFor(cfg, options), null);
  assert.throws(() => requireTracker(cfg, options), error => {
    expectCode("off")(error);
    assert.equal((error as TrackerError).message, "issue tracking is off (issue_tracker.kind: none)");
    return true;
  });
});
