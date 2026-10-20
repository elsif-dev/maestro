import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openStore } from "../../src/store/sqlite.ts";
import type { Run } from "../../src/store/store.ts";
import { createTree } from "../../src/tasks/tree.ts";

function claim(db: string, runId: string): Promise<{ id: string } | { status: string }> {
  return new Promise((resolve, reject) => {
    const entry = fileURLToPath(new URL("../helpers/claim-entry.ts", import.meta.url));
    const child = spawn(process.execPath, [entry, db, runId], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", code => code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(stderr)));
  });
}

test("two processes claiming one task produce exactly one winner", async () => {
  const dir = mkdtempSync(join(tmpdir(), "maestro-claim-race-"));
  const db = join(dir, "db.sqlite");
  const store = openStore(db);
  const { id, keys } = createTree(store, { title: "Race", tasks: [{ key: "one", title: "One" }] }, 1, dir);
  for (const runId of ["r1", "r2"]) {
    const run: Run = { id: runId, role: "dev", requested_tier: "cheap", label: runId, tags: {}, brief_path: "b",
      checkout: "c", cwd: "c", timeout_s: 1, deadline_at: 2, created_at: 1, status: "running", task_tree: id };
    store.insertRun(run);
  }
  const results = await Promise.all([claim(db, "r1"), claim(db, "r2")]);
  assert.deepEqual(results.map(result => "id" in result ? result.id : result.status).sort(), ["none_ready", keys.one].sort());
  assert.equal(store.tasks.events({ treeIds: [id], afterSeq: 0 }).filter(event => event.kind === "claimed").length, 1);
  store.close();
});
