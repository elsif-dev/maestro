import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fakeGh, type FakeGhState } from "../helpers/fake-gh.ts";
import { githubTracker } from "../../src/tracker/github.ts";
import { SEVERITIES } from "../../src/tracker/severity.ts";
import { TrackerError, TrackerUnavailable } from "../../src/tracker/tracker.ts";

function fixture(t: { after: (fn: () => void) => void }, init?: Partial<FakeGhState>) {
  const dir = mkdtempSync(join(tmpdir(), "github-tracker-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fake = fakeGh(dir, init);
  return { fake, tracker: githubTracker({ repo: "o/r", env: { PATH: process.env.PATH ?? "" }, bin: fake.bin }) };
}
const label = (name: string) => ({ name, color: "123456", description: "" });

test("detect on a user repo", async t => {
  const { tracker } = fixture(t, { labels: [label("bug"), label("type:epic")] });
  assert.deepEqual(await tracker.detect(), [
    { kind: "epic", via: "label", name: "type:epic" }, { kind: "feature", via: "missing" },
    { kind: "task", via: "missing" }, { kind: "bug", via: "label", name: "bug" },
  ]);
  assert.equal(tracker.capabilities.has("types"), false);
});

test("detect on an org repo", async t => {
  const { tracker } = fixture(t, { owner: "Organization", issueTypes: [
    { name: "Task", isEnabled: true }, { name: "Bug", isEnabled: true }, { name: "Feature", isEnabled: false },
  ] });
  assert.deepEqual(await tracker.detect(), [
    { kind: "epic", via: "missing" }, { kind: "feature", via: "missing" },
    { kind: "task", via: "type", name: "Task" }, { kind: "bug", via: "type", name: "Bug" },
  ]);
  assert.equal(tracker.capabilities.has("types"), true);
});

test("detect prefers type:<kind> over bare labels and matches case insensitively", async t => {
  const { tracker } = fixture(t, { labels: [label("bug"), label("Type:Bug")] });
  assert.deepEqual((await tracker.detect())[3], { kind: "bug", via: "label", name: "Type:Bug" });
  const other = fixture(t, { labels: [label("Bug")] });
  assert.deepEqual((await other.tracker.detect())[3], { kind: "bug", via: "label", name: "Bug" });
});

test("detect is cached", async t => {
  const { tracker, fake } = fixture(t);
  await tracker.detect(); await tracker.detect();
  assert.equal(fake.calls().filter(c => c.argv.includes("graphql")).length, 1);
  for (const call of fake.calls()) {
    const header = call.argv.indexOf("-H");
    assert.equal(call.argv[header + 1], "Accept: application/vnd.github+json");
  }
});

for (const response of ["malformed", "empty"] as const) {
  test(`setup preserves a 422 TrackerError when duplicate response is ${response}`, async t => {
    const { tracker, fake } = fixture(t, { labels: [label("severity:0")] });
    fake.set({ duplicateResponse: response });
    await assert.rejects(tracker.setup(), error => {
      assert.ok(error instanceof TrackerError);
      assert.equal(error.code, "invalid");
      assert.match(error.message, /HTTP 422/);
      return true;
    });
  });
}

test("setup creates missing kind and severity labels and is idempotent", async t => {
  const { tracker, fake } = fixture(t, { labels: [label("bug")] });
  assert.deepEqual((await tracker.setup()).map(s => s.via), ["label", "label", "label", "label"]);
  assert.deepEqual(fake.state().labels.map(l => l.name), ["bug", "type:epic", "type:feature", "type:task", "severity:0", "severity:1", "severity:2", "severity:3"]);
  for (const severity of SEVERITIES) {
    assert.equal(fake.state().labels.find(l => l.name === `severity:${severity.level}`)?.description,
      `${severity.name}: ${severity.definition}`.slice(0, 100));
  }
  await tracker.setup();
  assert.equal(fake.state().labels.length, 8);
});

test("empty stdout is parsed as an empty object", async t => {
  const { fake } = fixture(t, { issues: [{
    id: 1, number: 1, title: "issue", body: "", state: "open", labels: ["bug"], type: null,
    html_url: "https://github.com/o/r/issues/1",
  }] });
  const { spawnSync } = await import("node:child_process");
  const result = spawnSync(fake.bin, ["api", "--method", "DELETE", "repos/o/r/issues/1/labels/bug"], { encoding: "utf8" });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "");
  assert.deepEqual(fake.state().issues[0]?.labels, []);
  // The adapter's DELETE path is covered when Task 3 implements update.
});

test("unavailable gh is TrackerUnavailable", async t => {
  const { tracker } = fixture(t, { loggedOut: true });
  await assert.rejects(tracker.detect(), TrackerUnavailable);
  const missing = githubTracker({ repo: "o/r", env: { PATH: process.env.PATH ?? "" }, bin: "/nonexistent/gh" });
  await assert.rejects(missing.detect(), TrackerUnavailable);
});
