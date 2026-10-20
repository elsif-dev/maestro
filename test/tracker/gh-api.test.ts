import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ghApi, ghJson } from "../../src/tracker/gh-api.ts";
import { TrackerError, TrackerUnavailable } from "../../src/tracker/tracker.ts";
import { fakeGh, type FakeGhState } from "../helpers/fake-gh.ts";

function fixture(t: { after: (fn: () => void) => void }, init?: Partial<FakeGhState>) {
  const dir = mkdtempSync(join(tmpdir(), "gh-api-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fake = fakeGh(dir, init);
  return { fake, options: { bin: fake.bin, env: { PATH: process.env.PATH ?? "" } } };
}

test("ghJson returns parsed body", async t => {
  const { fake, options } = fixture(t);
  assert.deepEqual(await ghJson(options, ["user"]), { login: "me" });
  assert.deepEqual(fake.calls()[0]?.argv, ["api", "-H", "Accept: application/vnd.github+json", "user"]);
});

test("ghApi returns raw text", async t => {
  const { options } = fixture(t);
  assert.deepEqual(JSON.parse(await ghApi(options, ["user"])), { login: "me" });
});

test("logged-out gh is TrackerUnavailable", async t => {
  const { options } = fixture(t, { loggedOut: true });
  await assert.rejects(ghJson(options, ["user"]), TrackerUnavailable);
});

test("404 is TrackerError not_found", async t => {
  const { options } = fixture(t);
  await assert.rejects(ghJson(options, ["repos/o/r/issues/999"]), error => {
    assert.ok(error instanceof TrackerError);
    assert.equal(error.code, "not_found");
    return true;
  });
});

test("a missing gh binary is a TrackerError, not a TrackerUnavailable", async t => {
  const dir = mkdtempSync(join(tmpdir(), "gh-api-missing-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await assert.rejects(
    ghApi({ bin: join(dir, "no-such-gh"), env: { PATH: process.env.PATH ?? "" } }, ["user"]),
    error => {
      assert.ok(error instanceof TrackerError, "a missing binary is fatal, not worth retrying forever");
      assert.ok(!(error instanceof TrackerUnavailable));
      assert.match((error as Error).message, /not found/);
      return true;
    },
  );
});

test("maxBuffer lets ghApi read output over the 1 MiB default", async t => {
  const { options } = fixture(t, { jobLogs: { "1": "x".repeat(2 * 1024 * 1024) } });
  await assert.rejects(ghApi(options, ["repos/o/r/actions/jobs/1/logs"]));
  const text = await ghApi({ ...options, maxBuffer: 64 * 1024 * 1024 }, ["repos/o/r/actions/jobs/1/logs"]);
  assert.equal(text.length, 2 * 1024 * 1024);
});
