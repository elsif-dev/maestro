import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { makeRepo, repoWith, BASE } from "./config/helpers.ts";
import { makeProject } from "./helpers/project.ts";

test("test workers and child processes use the per-run temp directory", (t) => {
  const runDir = tmpdir();
  if (!/^maestro-test-run-/.test(basename(runDir))) {
    t.skip("requires the npm test global setup");
    return;
  }
  assert.equal(process.env.TMPDIR, runDir);

  const childTmpdir = execFileSync(process.execPath, ["-e", "process.stdout.write(require('node:os').tmpdir())"], {
    encoding: "utf8",
  });
  assert.equal(childTmpdir, runDir);
  assert.equal(dirname(makeProject().root), runDir);
  assert.equal(dirname(makeRepo({ "config.yml": BASE })), runDir);
  assert.equal(dirname(repoWith(BASE)), runDir);
});

test("shared helpers remove their repos when a plain test process exits", () => {
  const isolatedTmp = mkdtempSync(join(tmpdir(), "maestro-helper-check-"));
  try {
    const script = `
      import { makeProject } from './test/helpers/project.ts';
      import { makeRepo, repoWith, BASE } from './test/config/helpers.ts';
      console.log(JSON.stringify([makeProject().root, makeRepo({ 'config.yml': BASE }), repoWith(BASE)]));
    `;
    const roots = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: process.cwd(),
      env: { ...process.env, TMPDIR: isolatedTmp },
      encoding: "utf8",
    })) as string[];
    assert.equal(roots.length, 3);
    for (const root of roots) assert.equal(existsSync(root), false, `${root} survived process exit`);
  } finally {
    rmSync(isolatedTmp, { recursive: true, force: true });
  }
});
