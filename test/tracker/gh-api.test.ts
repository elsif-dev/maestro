import assert from "node:assert/strict";
import { chmodSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ghApi, ghJson } from "../../src/tracker/gh-api.ts";
import { GitHubAuthError } from "../../src/tracker/github-errors.ts";
import { TrackerError, TrackerUnavailable } from "../../src/tracker/tracker.ts";
import { fakeGh, type FakeGhState } from "../helpers/fake-gh.ts";
import { tempDir } from "../helpers/tmp.ts";

function fixture(t: { after: (fn: () => void) => void }, init?: Partial<FakeGhState>) {
  const dir = tempDir("gh-api-");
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
  const dir = tempDir("gh-api-missing-");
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

function scriptedGh(t: { after: (fn: () => void) => void }, body: string) {
  const dir = tempDir("gh-api-scripted-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "gh");
  writeFileSync(bin, `#!/usr/bin/env node\n${body}\n`);
  chmodSync(bin, 0o755);
  return { bin, env: { PATH: process.env.PATH ?? "" } };
}

test("gh exiting 0 with truncated JSON is TrackerUnavailable naming the call and byte count (#416)", async t => {
  const options = scriptedGh(t, `process.stdout.write('[{"check_runs":[{"id":1]');`);
  await assert.rejects(ghJson(options, ["--paginate", "--slurp", "repos/o/r/commits/abc/check-runs"]), error => {
    assert.ok(error instanceof TrackerUnavailable, "truncated output is a blip worth retrying");
    assert.match((error as Error).message, /repos\/o\/r\/commits\/abc\/check-runs/);
    assert.match((error as Error).message, /24 bytes/);
    return true;
  });
});

test("gh failing to decode a 5xx body is TrackerUnavailable naming the call and exit status (#416)", async t => {
  const options = scriptedGh(t, `process.stdout.write('[]'); process.stderr.write('unexpected end of JSON input\\n'); process.exitCode = 1;`);
  await assert.rejects(ghJson(options, ["repos/o/r/pulls/5"]), error => {
    assert.ok(error instanceof TrackerUnavailable);
    assert.match((error as Error).message, /unexpected end of JSON input/);
    assert.match((error as Error).message, /repos\/o\/r\/pulls\/5/);
    assert.match((error as Error).message, /exit 1, stdout 2 bytes/);
    return true;
  });
});

test("output over maxBuffer is reported as such, not as a timeout", async t => {
  const { options } = fixture(t, { jobLogs: { "1": "x".repeat(2 * 1024 * 1024) } });
  await assert.rejects(ghApi(options, ["repos/o/r/actions/jobs/1/logs"]), error => {
    assert.ok(error instanceof TrackerError);
    assert.ok(!(error instanceof TrackerUnavailable), "an output that is too large will not shrink on retry");
    assert.match((error as Error).message, /exceeded/);
    assert.doesNotMatch((error as Error).message, /timed out/);
    return true;
  });
});

test("an auth failure that also prints a decode error keeps its auth message", async t => {
  const options = scriptedGh(t, `process.stderr.write('gh: Bad credentials (HTTP 401)\\nunexpected end of JSON input\\n'); process.exitCode = 1;`);
  await assert.rejects(ghJson(options, ["user"]), error => {
    assert.ok(error instanceof GitHubAuthError);
    assert.match((error as Error).message, /Bad credentials/);
    return true;
  });
});
