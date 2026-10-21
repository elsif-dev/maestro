import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { status } from "../../src/dispatch/status.ts";
import { recordPath } from "../../src/serve/lifecycle.ts";
import { makeProject } from "../helpers/project.ts";

test("status adds the docs URL from the matching worktree serve record", () => {
  const p = makeProject();
  const path = join(p.root, ".maestro/worktrees/feat-docs");
  const branch = "feat/docs";
  p.store.insertRun({ id: "r", role: "explorer", requested_tier: "free-cloud", label: "", tags: {},
    brief_path: "b", checkout: p.root, cwd: path, timeout_s: 60, deadline_at: 1, created_at: 1, status: "running",
    worktree: { path, branch, base: "main", links: [], mux: "none", ref: null } });
  p.store.insertAttempt({ run_id: "r", n: 1, tier: "free-cloud", runtime: "opencode", model: "local/qwen", argv: [], env: {}, mux: "none", log_path: "missing" });
  const record = recordPath(p.root, branch);
  mkdirSync(join(p.root, ".maestro/runs/serve"), { recursive: true });
  writeFileSync(record, JSON.stringify({ port: 3456, pid: 123, root: path }));
  try {
    assert.equal(status(p.ctx(), { ids: ["r"] })[0]?.docs_url, "http://127.0.0.1:3456/docs/");
    writeFileSync(record, JSON.stringify({ port: 3456, pid: 123, root: join(p.root, "other") }));
    assert.equal(status(p.ctx(), { ids: ["r"] })[0]?.docs_url, undefined);
  } finally { p.store.close(); }
});
