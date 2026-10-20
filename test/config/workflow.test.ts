import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../../src/config/load.ts";
import { ConfigError } from "../../src/config/schema.ts";
import { BASE, repoWith } from "./helpers.ts";

function errors(config: string, local?: string): string[] {
  try { loadConfig(repoWith(config, local)); } catch (e) {
    assert.ok(e instanceof ConfigError);
    return e.messages;
  }
  assert.fail("expected ConfigError");
}

test("workflow defaults test_command", () => {
  assert.deepEqual(loadConfig(repoWith(BASE)).workflow, { test_command: "npm test" });
});

test("local workflow overrides one key and keeps the other", () => {
  const cfg = loadConfig(repoWith(BASE + "workflow: {test_command: 'pnpm test', signoff_url: 'https://example.test'}\n", "workflow: {test_command: 'npm run check'}\n"));
  assert.deepEqual(cfg.workflow, { test_command: "npm run check", signoff_url: "https://example.test" });
});

test("unknown workflow key is attributed to its file", () => {
  assert.ok(errors(BASE, "workflow: {bogus: true}\n").includes("config.local.yml: workflow: unknown key bogus"));
});

test("workflow rejects a signoff URL without an HTTP scheme", () => {
  assert.ok(errors(BASE + "workflow: {signoff_url: 'file:///tmp'}\n").includes("config.yml: workflow.signoff_url: must start with http:// or https://"));
});
