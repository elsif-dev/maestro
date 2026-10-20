import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { MAESTRO_REPO, VERSION } from "../../src/version.ts";
import { repoFromRemote } from "../../src/tracker/repo.ts";
import { redact } from "../../src/bugreport/redact.ts";
import { renderReport, prefilledUrl } from "../../src/bugreport/report.ts";

test("package repository and version agree with the fixed target", () => {
  const pkg = JSON.parse(readFileSync(fileURLToPath(new URL("../../package.json", import.meta.url)), "utf8"));
  assert.equal(repoFromRemote(pkg.repository.url.replace(/^git\+/, "")), MAESTRO_REPO);
  assert.equal(pkg.version, VERSION);
});

test("redact secrets, known token shapes, paths, and remain idempotent", () => {
  const env = { API_TOKEN: "secret-value", SHORT_KEY: "abc", NORMAL: "visible" };
  const input = ["secret-value", "abc", "ghp_" + "a".repeat(20), "github_pat_" + "b".repeat(24),
    "sk-ant-" + "c".repeat(20), "xoxb-" + "d".repeat(20), "AKIA" + "A".repeat(16),
    "Bearer abc.def-123", "https://user:pass@example.com/x", "/home/me/project/file", "/home/me/other"].join("\n");
  const out = redact(input, { env, projectRoot: "/home/me/project", home: "/home/me" });
  assert.match(out, /<redacted:API_TOKEN>/);
  assert.match(out, /abc/);
  assert.equal((out.match(/<redacted>/g) ?? []).length, 7);
  assert.match(out, /<project>\/file/);
  assert.match(out, /~\/other/);
  assert.equal(redact(out, { env, projectRoot: "/home/me/project", home: "/home/me" }), out);
});

test("redact credential headers, sensitive assignments, and PEM private keys", () => {
  const input = [
    "Authorization: Basic dXNlcjpwYXNz", "Proxy-Authorization: Token abc123", "Cookie: sid=private", "Set-Cookie: sid=private",
    "X-Api-Key: private-key", "X-Service-Token: private-token", "X-Client-Key: another-key",
    "https://example.test/?token=project-secret&safe=visible", "password=hunter2", "client_secret: project-secret",
    '"access_key": "project-secret"', "signature=abcdef", "session: abc123", "credential=abc123",
    "-----BEGIN RSA PRIVATE KEY-----\nprivate-data\n-----END RSA PRIVATE KEY-----",
  ].join("\n");
  const out = redact(input, { env: {}, projectRoot: "", home: "" });
  for (const secret of ["dXNlcjpwYXNz", "abc123", "private-key", "private-token", "another-key", "project-secret", "hunter2", "abcdef", "private-data"]) assert.doesNotMatch(out, new RegExp(secret));
  assert.match(out, /Authorization: <redacted>/);
  assert.match(out, /token=<redacted>/);
  assert.match(out, /safe=visible/);
  assert.equal(redact(out, { env: {}, projectRoot: "", home: "" }), out);
});

test("redact keys containing sensitive words across query, assignment, and JSON forms", () => {
  const input = [
    "https://example.test/?access_token=query-secret-1&safe=visible",
    "GITHUB_TOKEN=assignment-secret-2", "X_API_KEY: header-secret-3", "db_password=database-secret-4",
    "client-secret: client-secret-5", '"access_token": "json-secret-6"',
  ].join("\n");
  const out = redact(input, { env: {}, projectRoot: "", home: "" });
  for (const secret of ["query-secret-1", "assignment-secret-2", "header-secret-3", "database-secret-4", "client-secret-5", "json-secret-6"]) assert.doesNotMatch(out, new RegExp(secret));
  for (const key of ["access_token", "GITHUB_TOKEN", "X_API_KEY", "db_password", "client-secret"]) assert.match(out, new RegExp(`${key}[:=]\\s*<redacted>`));
  assert.match(out, /"access_token": "<redacted>"/);
  assert.match(out, /safe=visible/);
  assert.equal(redact(out, { env: {}, projectRoot: "", home: "" }), out);
});

test("redact whole quoted assignment values while preserving quotes", () => {
  const input = `password: "secret phrase"\ndb_password='other phrase'\nauth_token: 'third phrase'\n"access_token": 'json phrase'`;
  const out = redact(input, { env: {}, projectRoot: "", home: "" });
  assert.equal(out, `password: "<redacted>"\ndb_password='<redacted>'\nauth_token: '<redacted>'\n"access_token": '<redacted>'`);
  assert.equal(redact(out, { env: {}, projectRoot: "", home: "" }), out);
});

test("redact auth credentials but preserve author fields", () => {
  const input = ["author: Jane Doe", "authority: Jane Doe", "authored: Jane Doe", "auth: secret-one", "auth_token: secret-two", "authorization: secret-three", "x-auth: secret-four", "oauth: secret-five", "basic_auth: secret-six"].join("\n");
  const out = redact(input, { env: { AUTHOR: "Jane Doe" }, projectRoot: "", home: "" });
  assert.match(out, /^author: Jane Doe\nauthority: Jane Doe\nauthored: Jane Doe/m);
  for (const secret of ["secret-one", "secret-two", "secret-three", "secret-four", "secret-five", "secret-six"]) assert.doesNotMatch(out, new RegExp(secret));
});

test("env redaction skips common literals even for sensitive names", () => {
  const env = { GH_AUTH_ENABLED: "true", API_TOKEN: "12345678", SESSION_KEY: "secret123" };
  assert.equal(redact("true 12345678 secret123", { env, projectRoot: "", home: "" }), "true 12345678 <redacted:SESSION_KEY>");
});

test("report and URL never include structured secrets from run logs", () => {
  const input = { title: "Crash", summary: "summary", happened: "Authorization: Basic dXNlcjpwYXNz", repro: "step", expected: "works", actual: "fails", severity: 2 as const, severityReason: "limited" };
  const diagnostics = { maestro: { version: VERSION, sha: "abc" }, plugin: { version: "1" }, node: "v24", os: "linux", runtimes: { claude: "none", codex: "none", opencode: "none" }, multiplexer: "none", runLogs: [{ run: "abc", tail: "?token=project-secret\nCookie: sid=private" }] };
  const body = renderReport(input, diagnostics);
  const url = prefilledUrl(input.title, body, 2);
  for (const value of ["dXNlcjpwYXNz", "project-secret", "sid=private"]) {
    assert.doesNotMatch(body, new RegExp(value));
    assert.doesNotMatch(decodeURIComponent(url), new RegExp(value));
  }
});

test("report body and prefilled URL exclude quoted secret phrases", () => {
  const input = { title: "Crash", summary: "summary", happened: `password: "secret phrase"\nauthor: Jane Doe`, repro: "step", expected: "works", actual: "fails", severity: 2 as const, severityReason: "limited" };
  const diagnostics = { maestro: { version: VERSION, sha: "abc" }, plugin: { version: "1" }, node: "v24", os: "linux", runtimes: { claude: "none", codex: "none", opencode: "none" }, multiplexer: "none", runLogs: [{ run: "abc", tail: "db_password='other phrase'" }] };
  const body = renderReport(input, diagnostics);
  const url = decodeURIComponent(prefilledUrl(input.title, body, 2));
  for (const output of [body, url]) {
    assert.doesNotMatch(output, /phrase/);
    assert.match(output, /author: Jane Doe/);
    assert.match(output, /password: "<redacted>"/);
    assert.match(output, /db_password='<redacted>'/);
  }
});

test("report renders sections and caps prefilled URL with logs removed first", () => {
  const input = { title: "Crash", summary: "hello", happened: "command\nerror", repro: "step", expected: "works", actual: "fails", severity: 2 as const, severityReason: "limited", };
  const diagnostics = { maestro: { version: VERSION, sha: "abc" }, plugin: { version: "1" }, node: "v24", os: "linux", runtimes: { claude: "none", codex: "none", opencode: "none" }, multiplexer: "none", runLogs: [{ run: "abc", tail: "log" }] };
  const body = renderReport(input, diagnostics);
  for (const section of ["## Summary", "## What happened", "## Steps to reproduce", "## Expected", "## Actual", "## Severity", "## Environment", "## Run log excerpt"]) assert.match(body, new RegExp(section));
  assert.match(body, /severity:2 Moderate — limited/);
  const url = prefilledUrl("Crash", body + "x".repeat(10000), 2);
  assert.ok(url.length <= 7000);
  assert.match(decodeURIComponent(url), /truncated; full report attached/);
});

test("prefilled URL caps long and multibyte titles within 7000 encoded characters", () => {
  for (const title of ["a".repeat(8000), "😀".repeat(3000)]) {
    const url = prefilledUrl(title, "body", 2);
    assert.ok(url.length <= 7000, String(url.length));
    assert.match(decodeURIComponent(url), /…/);
  }
});
