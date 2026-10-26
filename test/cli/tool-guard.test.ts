import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tempDir } from "../helpers/tmp.ts";

const BIN = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "cli", "bin.ts");
const invoke = (root: string, input: string) => spawnSync(process.execPath, [BIN, "_tool-guard", "--write", root], {
  cwd: dirname(root), input, encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "--no-warnings" },
});
const decision = (out: string) => JSON.parse(out).hookSpecificOutput as {
  hookEventName: string; permissionDecision: string; permissionDecisionReason: string;
};

test("_tool-guard bin fast path allows a docs write with exit 0 JSON", () => {
  const cwd = tempDir("maestro-guard-bin-");
  const docs = join(cwd, "docs"); mkdirSync(docs);
  const r = invoke(docs, JSON.stringify({ cwd, toolName: "write", toolInput: { file_path: "docs/page.md" } }));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, "");
  assert.deepEqual(decision(r.stdout), { hookEventName: "PreToolUse", permissionDecision: "allow", permissionDecisionReason: decision(r.stdout).permissionDecisionReason });
  assert.equal(typeof decision(r.stdout).permissionDecisionReason, "string");
});

test("_tool-guard bin fast path denies outside writes and malformed JSON with exit 0", () => {
  const cwd = tempDir("maestro-guard-bin-");
  const docs = join(cwd, "docs"); mkdirSync(docs);
  for (const input of [JSON.stringify({ cwd, tool_name: "write", tool_input: { file_path: "../outside.md" } }), "{broken"]) {
    const r = invoke(docs, input);
    assert.equal(r.status, 0, r.stderr);
    const d = decision(r.stdout);
    assert.equal(d.hookEventName, "PreToolUse");
    assert.equal(d.permissionDecision, "deny");
    assert.ok(d.permissionDecisionReason.length > 0);
  }
});

test("_tool-guard accepts write globs and rejects unknown flags", () => {
  const cwd = tempDir("maestro-guard-bin-");
  const docs = join(cwd, "docs"); mkdirSync(docs);
  const input = JSON.stringify({ cwd, tool_name: "write", tool_input: { file_path: "docs/page.md" } });
  const accepted = spawnSync(process.execPath, [BIN, "_tool-guard", "--write-glob", join(docs, "*.md")], { cwd, input, encoding: "utf8" });
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.equal(decision(accepted.stdout).permissionDecision, "allow");
  const rejected = spawnSync(process.execPath, [BIN, "_tool-guard", "--unexpected", docs], { cwd, input, encoding: "utf8" });
  assert.equal(rejected.status, 0, rejected.stderr);
  assert.equal(decision(rejected.stdout).permissionDecision, "deny");
});

test("_tool-guard bin fast path does not load the full CLI", () => {
  const cwd = tempDir("maestro-guard-bin-");
  const docs = join(cwd, "docs"); mkdirSync(docs);
  const record = `import { registerHooks } from "node:module"; const seen = []; registerHooks({ resolve(s, c, next) { const r = next(s, c); seen.push(r.url); return r; } }); process.on("exit", () => process.stderr.write(JSON.stringify(seen)));`;
  const r = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(record)}`, BIN, "_tool-guard", "--write", docs], {
    cwd, input: JSON.stringify({ cwd, tool_name: "read_file", tool_input: { file_path: "README.md" } }), encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(decision(r.stdout).permissionDecision, "allow");
  const imports = JSON.parse(r.stderr) as string[];
  assert.equal(imports.some((url) => url.endsWith("/cli/main.ts")), false);
});
