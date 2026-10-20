import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILTIN_DIR, loadBuiltins } from "../../src/config/builtin.ts";
import { loadConfig } from "../../src/config/load.ts";
import { ConfigError } from "../../src/config/schema.ts";
import { BASE, repoWith } from "./helpers.ts";

const noRoles = BASE.slice(0, BASE.indexOf("roles:\n"));
const names = ["explorer", "analyst", "pm", "ux-designer", "architect", "po", "qa", "triager", "dev", "reviewer", "tech-writer"];

function errors(config: string, local?: string): string[] {
  try { loadConfig(repoWith(config, local)); }
  catch (error) {
    assert.ok(error instanceof ConfigError, String(error));
    return error.messages;
  }
  assert.fail("expected ConfigError");
}

test("no roles and no agents loads all eleven with issue access for triage and epic priority", () => {
  const roles = loadConfig(repoWith(noRoles)).roles;
  assert.deepEqual(Object.keys(roles), names);
  assert.equal(roles.triager?.grants.issues, true);
  assert.equal(roles.pm?.grants.issues, true);
});

test("qa built-in has its doc access and workflow prompt", () => {
  const qa = loadBuiltins().qa!;
  assert.equal(qa.access, "docs");
  assert.equal(qa.weight, "standard");
  assert.equal(qa.worktree, false);
  assert.match(qa.prompt, /qa-plan\.md/);
  assert.match(qa.prompt, /maestro feature signoff/);
  assert.match(qa.prompt, /--by qa/);
});

test("po built-in describes PRD slicing and supporting tasks", () => {
  assert.equal(loadBuiltins().po?.description, "Reviews PRD slicing and proposes supporting tasks.");
});

test("agents subset", () => {
  const cfg = loadConfig(repoWith(`${noRoles}agents: [dev]\nroles:\n  mine:\n    description: Custom.\n    access: read\n    prompt: Mine.\n`));
  assert.deepEqual(Object.keys(cfg.roles), ["dev", "mine"]);
});

test("patch on a disabled built-in", () => {
  assert.ok(errors(`${BASE}agents: [dev]\n`).includes("config.yml: roles.explorer: explorer is a built-in agent that is not enabled; add it to agents"));
});

test("agents: [] keeps only custom roles", () => {
  const cfg = loadConfig(repoWith(`${noRoles}agents: []\nroles:\n  mine:\n    description: Custom.\n    access: read\n    prompt: Mine.\n`));
  assert.deepEqual(Object.keys(cfg.roles), ["mine"]);
});

test("patch changes only what it sets", () => {
  const cfg = loadConfig(repoWith(`${noRoles}agents: [dev]\nroles:\n  dev: {floor: sonnet}\n`));
  const builtin = loadBuiltins().dev!;
  assert.equal(cfg.roles.dev?.floor, "sonnet");
  assert.equal(cfg.roles.dev?.description, builtin.description);
  assert.equal(cfg.roles.dev?.access, builtin.access);
  assert.equal(cfg.roles.dev?.prompt, builtin.prompt.trim());
});

test("prompt replaces persona", () => {
  const cfg = loadConfig(repoWith(`${noRoles}agents: [dev]\nroles:\n  dev: {prompt: Replacement.}\n`));
  assert.equal(cfg.roles.dev?.prompt, "Replacement.");
});

test("local prompt beats committed prompt_file over a built-in", () => {
  const cfg = loadConfig(repoWith(`${noRoles}agents: [dev]\nroles:\n  dev: {prompt_file: roles/dev.md}\n`, "roles:\n  dev: {prompt: Local.}\n", { "roles/dev.md": "Committed." }));
  assert.equal(cfg.roles.dev?.prompt, "Local.");
});

test("unknown agent", () => {
  assert.deepEqual(errors(`${noRoles}agents: [unknown]\n`), [
    `config.yml: agents[0]: unknown agent unknown; known: ${names.join(", ")}`,
  ]);
});

test("local agent errors name config.local.yml", () => {
  assert.deepEqual(errors(noRoles, "agents: [unknown]\n"), [
    `config.local.yml: agents[0]: unknown agent unknown; known: ${names.join(", ")}`,
  ]);
});

test("invalid committed and local patches name their own files", () => {
  assert.ok(errors(`${noRoles}roles:\n  dev: {bogus: true}\n`).includes("config.yml: roles.dev: unknown key bogus"));
  assert.ok(errors(noRoles, "roles:\n  dev: {bogus: true}\n").includes("config.local.yml: roles.dev: unknown key bogus"));
  assert.ok(errors(`${noRoles}roles:\n  dev: null\n`).some((message) => message.startsWith("config.yml: roles.dev:")));
});

test("BUILTIN_DIR points at the package agents/", () => {
  assert.ok(BUILTIN_DIR.endsWith("/agents/"));
  assert.ok(existsSync(join(BUILTIN_DIR, "agents.yml")));
});

test("broken agents.yml names the file", () => {
  const dir = mkdtempSync(join(tmpdir(), "maestro-builtin-"));
  writeFileSync(join(dir, "agents.yml"), "dev: {access: write, weight: heavy, prompt_file: dev.md}\n");
  assert.throws(() => loadBuiltins(dir), (error: unknown) => {
    assert.ok(error instanceof ConfigError, String(error));
    assert.ok(error.message.startsWith("agents/agents.yml:"), error.message);
    return true;
  });
});
