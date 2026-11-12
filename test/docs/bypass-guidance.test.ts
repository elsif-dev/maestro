import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const reviewer = () => readFileSync(new URL("../../.maestro/roles/reviewer.md", import.meta.url), "utf8");
const verify = () => readFileSync(new URL("../../plugin/skills/feature-start/stages/f7-verify.md", import.meta.url), "utf8");
const setup = () => readFileSync(new URL("../../docs/setup.md", import.meta.url), "utf8");

test("F10 S13 reviewer.md replaces the direct npm run test:quiet instruction with the acquire/poll/release path", () => {
  const body = reviewer().replaceAll("`", "");
  assert.match(body, /Before running the configured test command, call lease_acquire with its command\./);
  assert.match(body, /If it returns queued, do not run it; poll with lease_poll until granted\./);
  assert.match(body, /Run it once and call lease_release as soon as it ends, even if it failed\./);
  assert.ok(!body.includes("npm run test:quiet"), "the old direct Bash instruction must be gone");
});

test("F10 S13 reviewer.md names both strategies and the backgrounded-command rule", () => {
  const body = reviewer().replaceAll("`", "");
  assert.match(body, /With workflow\.lease_hook: deny, a direct Bash call is denied and points here\./);
  assert.match(body, /With grant, Claude rewrites a foreground call to lease exec/);
  assert.match(body, /A command backgrounded with & is denied even under grant, because the wrapper would exit before the command finishes\./);
});

test("F10 S13 f7-verify.md replaces the bare workflow.test_command instruction with the lease path", () => {
  const body = verify().replaceAll("`", "");
  assert.match(body, /Run workflow\.test_command through the configured lease path/);
  assert.match(body, /lease_acquire \/ lease_poll until granted, then run once and lease_release/);
  assert.match(body, /issue the Claude Bash call in the foreground and follow its deny\/grant hook behavior/);
});

test("F10 S13 f7-verify.md states the background rule and that feature check/signoff are not configured heavy commands", () => {
  const body = verify().replaceAll("`", "");
  assert.match(body, /A Bash command ending in & is denied under both strategies unless a held lease already covers it\./);
  assert.match(body, /Run maestro feature check and maestro feature signoff directly; they are not configured heavy commands\./);
});

test("F10 S13 docs/setup.md documents the deny/grant hook behavior, the background rule, and the lease_hook: deny example", () => {
  const body = setup().replaceAll("`", "");
  assert.match(body, /workflow\.lease_hook is deny by default; set it to grant to use immediate wrapper admission\./);
  assert.match(body, /Deny blocks an uncovered configured command and points to lease_acquire, lease_poll, and lease_release\./);
  assert.match(body, /refusal exits 75 without queueing/);
  assert.match(body, /A command backgrounded with & is denied even under grant and is not wrapped\./);
  assert.match(body, /lease_hook: deny/);
});

test("F10 S13 docs/setup.md states the honest unobserved runtime gap", () => {
  const body = setup().replaceAll("`", "");
  assert.match(body, /Claude coverage is observed, including zero counts; Codex, OpenCode, and Grok are unobserved\./);
  assert.match(body, /Grok's existing PreToolUse hook guards documentation writes and does not observe shell commands\./);
});
