import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../helpers/tmp.ts";

type Decision = { permissionDecision: "allow" | "deny"; permissionDecisionReason: string };
const decide = async (payload: unknown, roots: string[]): Promise<Decision> => {
  const { toolGuardDecision } = await import("../../src/runtimes/tool-guard.ts");
  return toolGuardDecision(payload, roots);
};
const payload = (cwd: string, tool_name: string, file_path?: string): unknown => ({
  cwd, tool_name, tool_input: file_path === undefined ? {} : { file_path },
});

test("tool guard allows docs writes with absolute and cwd-relative file paths", async () => {
  const cwd = tempDir("maestro-guard-");
  const docs = join(cwd, "docs"); mkdirSync(docs);
  for (const path of ["docs/page.md", join(docs, "page.md")]) {
    assert.equal((await decide(payload(cwd, "write", path), [docs])).permissionDecision, "allow", path);
  }
  assert.equal((await decide({ cwd, toolName: "search_replace", toolInput: { file_path: "docs/page.md" } }, [docs])).permissionDecision, "allow");
});

test("tool guard denies traversal, sibling prefixes and symlink escapes", async () => {
  const cwd = tempDir("maestro-guard-");
  const docs = join(cwd, "docs");
  const outside = join(cwd, "outside");
  mkdirSync(docs); mkdirSync(outside);
  symlinkSync(outside, join(docs, "linked"), "dir");
  for (const path of ["docs/../outside/page.md", "docs-evil/page.md", "docs/linked/page.md", join(outside, "page.md")]) {
    assert.equal((await decide(payload(cwd, "write", path), [docs])).permissionDecision, "deny", path);
  }
});

test("tool guard denies write aliases without a safe file_path", async () => {
  const cwd = tempDir("maestro-guard-");
  const docs = join(cwd, "docs"); mkdirSync(docs);
  for (const tool of ["write", "search_replace", "hashline_edit", "Delete", "StrReplace", "EditNotebook", "write_file"]) {
    assert.equal((await decide(payload(cwd, tool), [docs])).permissionDecision, "deny", tool);
    assert.equal((await decide(payload(cwd, tool, "../outside.md"), [docs])).permissionDecision, "deny", tool);
    assert.equal((await decide(payload(cwd, tool, "docs/page.md"), [docs])).permissionDecision, "allow", tool);
  }
});

test("tool guard denies shell and indirect writers", async () => {
  const cwd = tempDir("maestro-guard-");
  const docs = join(cwd, "docs"); mkdirSync(docs);
  for (const tool of ["run_terminal_command", "spawn_subagent", "image_gen", "image_edit", "workflow"]) {
    assert.equal((await decide(payload(cwd, tool, "docs/page.md"), [docs])).permissionDecision, "deny", tool);
  }
});

test("tool guard allows reads and Maestro MCP calls", async () => {
  const cwd = tempDir("maestro-guard-");
  const docs = join(cwd, "docs"); mkdirSync(docs);
  assert.equal((await decide(payload(cwd, "read_file", "../outside.md"), [docs])).permissionDecision, "allow");
  assert.equal((await decide(payload(cwd, "maestro__inbox"), [docs])).permissionDecision, "allow");
});

test("tool guard fails closed for malformed payloads and invalid roots", async () => {
  const cwd = tempDir("maestro-guard-");
  const docs = join(cwd, "docs"); mkdirSync(docs);
  for (const bad of [null, "broken", {}, { cwd, tool_name: "write", tool_input: null }]) {
    assert.equal((await decide(bad, [docs])).permissionDecision, "deny");
  }
  assert.equal((await decide(payload(cwd, "write", "docs/page.md"), ["relative/docs"])).permissionDecision, "deny");
  assert.equal((await decide(payload(cwd, "write", "docs/page.md"), [])).permissionDecision, "deny");
});
