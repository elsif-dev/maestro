import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
  assert.deepEqual(loadConfig(repoWith(BASE)).workflow, { test_command: "npm test", lease_hook: "deny", auto_approve: [] });
});

test("local workflow overrides one key and keeps the other", () => {
  const cfg = loadConfig(repoWith(BASE + "workflow: {test_command: 'pnpm test', signoff_url: 'https://example.test'}\n", "workflow: {test_command: 'npm run check'}\n"));
  assert.deepEqual(cfg.workflow, { test_command: "npm run check", signoff_url: "https://example.test", lease_hook: "deny", auto_approve: [] });
});

test("F1 S1 omitted auto_approve and an explicit empty list load []", () => {
  assert.deepEqual(loadConfig(repoWith(BASE + "workflow: {test_command: 'npm test'}\n")).workflow.auto_approve, []);
  assert.deepEqual(loadConfig(repoWith(BASE + "workflow: {auto_approve: []}\n")).workflow.auto_approve, []);
});

test("F1 S2 each allowed subset loads in the order written", () => {
  const cases = [
    [["hld"], ["hld"]],
    [["qa-plan"], ["qa-plan"]],
    [["plan"], ["plan"]],
    [["hld", "qa-plan"], ["hld", "qa-plan"]],
    [["qa-plan", "plan"], ["qa-plan", "plan"]],
    [["hld", "qa-plan", "plan"], ["hld", "qa-plan", "plan"]],
    [["plan", "hld"], ["plan", "hld"]],
  ] as const;
  for (const [input, expected] of cases) {
    assert.deepEqual(loadConfig(repoWith(BASE + `workflow: {auto_approve: [${input.join(", ")}]}`)).workflow.auto_approve, expected);
  }
});

test("F1 S2 a repeated legal name is stored once at its first position", () => {
  assert.deepEqual(loadConfig(repoWith(BASE + "workflow: {auto_approve: [hld, hld, plan]}\n")).workflow.auto_approve, ["hld", "plan"]);
  assert.deepEqual(loadConfig(repoWith(BASE + "workflow: {auto_approve: [plan, hld, hld]}\n")).workflow.auto_approve, ["plan", "hld"]);
});

test("F1 S3 each rejected name fails and names the entry", () => {
  for (const name of ["ux", "signoff", "merge", "prd", "idea", "HLD", " hld", ""]) {
    const message = errors(BASE + `workflow: {auto_approve: ['${name}']}\n`).join("\n");
    assert.ok(message.includes(`config.yml: workflow.auto_approve[0]: \"${name}\" is not an auto-approvable stage (hld, qa-plan, plan)`), message);
  }
  const messages = errors(BASE + "workflow: {auto_approve: [ux, signoff]}\n");
  assert.ok(messages.some((message) => message.includes('config.yml: workflow.auto_approve[0]: "ux" is not an auto-approvable stage (hld, qa-plan, plan)')));
  assert.ok(messages.some((message) => message.includes('config.yml: workflow.auto_approve[1]: "signoff" is not an auto-approvable stage (hld, qa-plan, plan)')));
  const local = errors(BASE, "workflow: {auto_approve: [ux]}\n");
  assert.ok(local.some((message) => message.includes('config.local.yml: workflow.auto_approve[0]: "ux" is not an auto-approvable stage (hld, qa-plan, plan)')));
});

test("F1 S4 a scalar or null auto_approve must be an array", () => {
  for (const value of ["hld", "null"]) {
    assert.ok(errors(BASE + `workflow: {auto_approve: ${value}}\n`).some((message) => message.includes("config.yml: workflow.auto_approve: must be array")));
  }
});

test("F1 S4 a non-string entry fails at its index", () => {
  const one = errors(BASE + "workflow: {auto_approve: [1]}\n");
  assert.ok(one.some((message) => message.includes("config.yml: workflow.auto_approve[0]: must be string")));
  const mixed = errors(BASE + "workflow: {auto_approve: [1, ux]}\n");
  assert.ok(mixed.some((message) => message.includes("config.yml: workflow.auto_approve[0]: must be string")));
  assert.ok(!mixed.some((message) => message.includes("not an auto-approvable stage")));
});

test("F1 S5 local auto_approve replaces the committed list", () => {
  assert.deepEqual(loadConfig(repoWith(BASE + "workflow: {auto_approve: [plan, qa-plan]}\n", "workflow: {auto_approve: [hld]}\n")).workflow.auto_approve, ["hld"]);
  assert.deepEqual(loadConfig(repoWith(BASE + "workflow: {auto_approve: [hld, qa-plan, plan]}\n", "workflow: {auto_approve: []}\n")).workflow.auto_approve, []);
  assert.deepEqual(loadConfig(repoWith(BASE + "workflow: {auto_approve: [hld]}\n", "workflow: {test_command: 'npm run check'}\n")).workflow.auto_approve, ["hld"]);
  const lease = loadConfig(repoWith(BASE + "workflow: {lease_hook: grant, auto_approve: [hld]}\n", "workflow: {test_command: 'npm run check'}\n")).workflow;
  assert.equal(lease.lease_hook, "grant");
  assert.deepEqual(lease.auto_approve, ["hld"]);
  assert.ok(errors(BASE + "workflow: {auto_approve: [ux]}\n", "workflow: {test_command: 'npm run check'}\n").some((message) => message.startsWith("config.yml:")));
});

test("F1 S6 package.json keeps the current runtime dependency set", () => {
  const packageJson = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { dependencies: Record<string, string> };
  assert.deepEqual(Object.keys(packageJson.dependencies).sort(), ["@modelcontextprotocol/server", "yaml", "zod"]);
});

test("F1 S8 parses that omit workflow do not share an auto_approve array", () => {
  const first = loadConfig(repoWith(BASE)).workflow.auto_approve;
  const second = loadConfig(repoWith(BASE)).workflow.auto_approve;
  assert.notStrictEqual(first, second);
  assert.deepEqual(first, []);
  assert.deepEqual(second, []);
  first.push("hld");
  assert.deepEqual(second, []);
  assert.deepEqual(loadConfig(repoWith(BASE)).workflow.auto_approve, []);
});

test("F10 S1 workflow lease_hook accepts grant and local overrides", () => {
  assert.equal(loadConfig(repoWith(BASE + "workflow: {lease_hook: grant}\n")).workflow.lease_hook, "grant");
  assert.equal(loadConfig(repoWith(BASE, "workflow: {lease_hook: grant}\n")).workflow.lease_hook, "grant");
});

test("F10 S1 invalid workflow lease_hook names its key", () => {
  assert.ok(errors(BASE + "workflow: {lease_hook: maybe}\n").some((e) => e.includes("workflow.lease_hook")));
});

test("unknown workflow key is attributed to its file", () => {
  assert.ok(errors(BASE, "workflow: {bogus: true}\n").includes("config.local.yml: workflow: unknown key bogus"));
});

test("workflow rejects a signoff URL without an HTTP scheme", () => {
  assert.ok(errors(BASE + "workflow: {signoff_url: 'file:///tmp'}\n").includes("config.yml: workflow.signoff_url: must start with http:// or https://"));
});
