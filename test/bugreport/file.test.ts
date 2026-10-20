import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeGh } from "../helpers/fake-gh.ts";
import { fileReport, searchDuplicates } from "../../src/bugreport/file.ts";
import type { Diagnostics } from "../../src/bugreport/diagnostics.ts";

const d: Diagnostics = { maestro: { version: "0.1.0", sha: "abc" }, plugin: { version: "0.1.0" }, node: "v26", os: "linux", runtimes: { claude: "none", codex: "none", opencode: "none" }, multiplexer: "none", runLogs: [] };
const input = { title: "Crash", summary: "summary", happened: "command failed", repro: "step", expected: "works", actual: "fails", severity: 2 as const, severityReason: "limited" };

test("dry run never invokes gh; filing and duplicate search target Maestro", async () => {
  const gh = fakeGh(mkdtempSync(join(tmpdir(), "maestro-report-gh-")), { labels: [{ name: "bug", color: "123456", description: "" }, { name: "severity:2", color: "123456", description: "" }] });
  const opts = { env: { PATH: process.env.PATH ?? "" }, bin: gh.bin };
  const dry = await fileReport({ input, diagnostics: d, dryRun: true }, opts);
  assert.equal(gh.calls().length, 0);
  assert.equal(dry.repo, "elsif-dev/maestro");
  assert.match(dry.digest, /^[0-9a-f]{64}$/);
  const filed = await fileReport({ input, diagnostics: d, confirmDigest: dry.digest }, opts);
  assert.match(filed.filed, /elsif-dev\/maestro\/issues\/\d+/);
  const found = await searchDuplicates("Crash", opts);
  assert.equal(found.results[0]?.title, "Crash");
  assert.match(gh.state().lastSearch ?? "", /repo:elsif-dev\/maestro/);
});

test("missing kind returns fallback without creating labels", async () => {
  const gh = fakeGh(mkdtempSync(join(tmpdir(), "maestro-report-gh-")));
  const opts = { env: { PATH: process.env.PATH ?? "" }, bin: gh.bin };
  const dry = await fileReport({ input, diagnostics: d, dryRun: true }, opts);
  const result = await fileReport({ input, diagnostics: d, confirmDigest: dry.digest }, opts);
  assert.ok(result.fallback);
  assert.equal(gh.state().labels.length, 0);
});

test("missing severity and unavailable GitHub return a manual fallback", async () => {
  const gh = fakeGh(mkdtempSync(join(tmpdir(), "maestro-report-gh-")), { labels: [{ name: "bug", color: "123456", description: "" }] });
  const opts = { env: { PATH: process.env.PATH ?? "" }, bin: gh.bin };
  const dry = await fileReport({ input, diagnostics: d, dryRun: true }, opts);
  const missing = await fileReport({ input, diagnostics: d, confirmDigest: dry.digest }, opts);
  assert.ok(missing.fallback);
  assert.equal(gh.state().labels.length, 1);
  assert.equal(gh.state().issues.length, 0);
  gh.set({ loggedOut: true });
  const unavailable = await fileReport({ input, diagnostics: d, confirmDigest: dry.digest }, opts);
  assert.ok(unavailable.fallback);
  assert.match(unavailable.fallback.markdown, /^# Crash\n\n/);
});

test("comment adds the report to an existing Maestro issue", async () => {
  const gh = fakeGh(mkdtempSync(join(tmpdir(), "maestro-report-gh-")), { issues: [{ id: 1001, number: 1, title: "Existing", body: "", state: "open", labels: ["bug"], type: null, html_url: "https://github.com/elsif-dev/maestro/issues/1" }] });
  const opts = { env: { PATH: process.env.PATH ?? "" }, bin: gh.bin };
  const dry = await fileReport({ input, diagnostics: d, commentOn: "#1", dryRun: true }, opts);
  const result = await fileReport({ input, diagnostics: d, commentOn: "#1", confirmDigest: dry.digest }, opts);
  assert.equal(result.commented, "https://github.com/elsif-dev/maestro/issues/1");
  assert.match(gh.state().issues[0]?.comments?.[0] ?? "", /## Summary/);
});

test("missing or stale digest previews without calling gh", async () => {
  const gh = fakeGh(mkdtempSync(join(tmpdir(), "maestro-report-gh-")));
  const opts = { env: { PATH: process.env.PATH ?? "" }, bin: gh.bin };
  const dry = await fileReport({ input, diagnostics: d, dryRun: true }, opts);
  const missing = await fileReport({ input, diagnostics: d }, opts);
  const stale = await fileReport({ input: { ...input, actual: "different" }, diagnostics: d, confirmDigest: dry.digest }, opts);
  assert.equal(missing.previewChanged, true);
  assert.equal(stale.previewChanged, true);
  assert.notEqual(stale.digest, dry.digest);
  assert.equal(gh.calls().length, 0);
});

test("duplicate search redacts query and handles unavailable gh", async () => {
  const gh = fakeGh(mkdtempSync(join(tmpdir(), "maestro-report-gh-")), { labels: [{ name: "bug", color: "123456", description: "" }] });
  const opts = { env: { PATH: process.env.PATH ?? "" }, bin: gh.bin, projectRoot: "/private/project" };
  const result = await searchDuplicates("token=project-secret /private/project", opts);
  assert.deepEqual(result.results, []);
  assert.doesNotMatch(gh.state().lastSearch ?? "", /project-secret|\/private\/project/);
  gh.set({ loggedOut: true });
  const unavailable = await searchDuplicates("Crash", opts);
  assert.equal(unavailable.results.length, 0);
  assert.match(unavailable.unavailable, /auth login/);
});

test("search and filed body redact embedded sensitive keys without env values", async () => {
  const gh = fakeGh(mkdtempSync(join(tmpdir(), "maestro-report-gh-")), { labels: [{ name: "bug", color: "123456", description: "" }, { name: "severity:2", color: "123456", description: "" }] });
  const opts = { env: { PATH: process.env.PATH ?? "" }, bin: gh.bin };
  const secretText = '?access_token=query-secret-1 GITHUB_TOKEN=assignment-secret-2 "access_token": "json-secret-3" X_API_KEY: key-secret-4 db_password=db-secret-5 client-secret=client-secret-6';
  await searchDuplicates(secretText, opts);
  const query = gh.state().lastSearch ?? "";
  for (const secret of ["query-secret-1", "assignment-secret-2", "json-secret-3", "key-secret-4", "db-secret-5", "client-secret-6"]) assert.doesNotMatch(query, new RegExp(secret));
  const report = { ...input, happened: secretText };
  const preview = await fileReport({ input: report, diagnostics: d, dryRun: true }, opts);
  const filed = await fileReport({ input: report, diagnostics: d, confirmDigest: preview.digest }, opts);
  assert.ok(filed.filed);
  const body = gh.state().issues[0]?.body ?? "";
  for (const secret of ["query-secret-1", "assignment-secret-2", "json-secret-3", "key-secret-4", "db-secret-5", "client-secret-6"]) assert.doesNotMatch(body, new RegExp(secret));
});

test("confirmation digest binds new issue versus comment target and normalizes refs", async () => {
  const gh = fakeGh(mkdtempSync(join(tmpdir(), "maestro-report-gh-")));
  const opts = { env: { PATH: process.env.PATH ?? "" }, bin: gh.bin };
  const fresh = await fileReport({ input, diagnostics: d, dryRun: true }, opts);
  const comment1 = await fileReport({ input, diagnostics: d, commentOn: "#1", dryRun: true }, opts);
  const comment1Url = await fileReport({ input, diagnostics: d, commentOn: "https://github.com/elsif-dev/maestro/issues/1", dryRun: true }, opts);
  const comment2 = await fileReport({ input, diagnostics: d, commentOn: "#2", dryRun: true }, opts);
  assert.equal(fresh.target, "new issue in elsif-dev/maestro");
  assert.equal(comment1.target, "comment on elsif-dev/maestro#1");
  assert.equal(comment1.digest, comment1Url.digest);
  assert.notEqual(fresh.digest, comment1.digest);
  assert.notEqual(comment1.digest, comment2.digest);
  for (const request of [
    { input, diagnostics: d, commentOn: "#1", confirmDigest: fresh.digest },
    { input, diagnostics: d, confirmDigest: comment1.digest },
    { input, diagnostics: d, commentOn: "#2", confirmDigest: comment1.digest },
  ]) {
    const result = await fileReport(request, opts);
    assert.equal(result.previewChanged, true);
  }
  assert.equal(gh.calls().length, 0);
});
