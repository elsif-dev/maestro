import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectDiagnostics, projectRootFor } from "../../src/bugreport/diagnostics.ts";
import { fakeBin } from "../helpers/fake-bin.ts";

test("diagnostics use injected binaries, newest log and redact every string without config", () => {
  const root = mkdtempSync(join(tmpdir(), "maestro-diagnostics-"));
  const bin = join(root, "bin"); mkdirSync(bin);
  for (const name of ["claude", "codex", "opencode"]) fakeBin(bin, name, { stdout: `v1 secret-value\nignored\n` });
  const runs = join(root, ".maestro", "runs"); mkdirSync(runs, { recursive: true });
  writeFileSync(join(runs, "abc.1.view.log"), "old");
  writeFileSync(join(runs, "abc.2.view.log"), Array.from({ length: 45 }, (_, i) => `${i} secret-value`).join("\n"));
  utimesSync(join(runs, "abc.1.view.log"), 1, 1);
  const d = collectDiagnostics({ env: { PATH: process.env.PATH ?? "", API_TOKEN: "secret-value" }, cwd: root, projectRoot: root,
    bins: { claude: join(bin, "claude"), codex: join(bin, "codex"), opencode: join(bin, "opencode") }, runs: ["abc", "missing"] });
  assert.equal(d.multiplexer, "unknown");
  assert.equal(d.runtimes.claude, "v1 <redacted:API_TOKEN>");
  assert.equal(d.runLogs[0]?.tail.split("\n").length, 40);
  assert.doesNotMatch(d.runLogs[0]?.tail ?? "", /secret-value/);
  assert.equal(d.runLogs[1]?.tail, "(no log found)");
  assert.throws(() => collectDiagnostics({ env: {}, cwd: root, projectRoot: root, runs: ["../escape"], bins: { claude: "missing", codex: "missing", opencode: "missing" } }), /invalid run id/);
});

test("project root uses git top-level and falls back to cwd", () => {
  const root = mkdtempSync(join(tmpdir(), "maestro-root-"));
  const nested = join(root, "nested"); mkdirSync(nested);
  assert.equal(projectRootFor(nested), nested);
  execFileSync("git", ["init", "-q", root]);
  assert.equal(projectRootFor(nested), root);
});
