import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { writePr } from "../../src/pr/state.ts";
import { fakeGh } from "../helpers/fake-gh.ts";
import { CONFIG, commitInit, makeProject, type Project } from "../helpers/project.ts";

const MAIN = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "cli", "main.ts");

type Out = { code: number | null; stdout: string; stderr: string; json: any };

function maestro(p: Project, args: string[], o: { env?: Record<string, string> } = {}): Promise<Out> {
  return new Promise((resolve, reject) => {
    const env = { ...p.ctx().env, ...o.env };
    const c = spawn(process.execPath, [MAIN, ...args], { cwd: p.root, env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    c.stdout.on("data", (d) => (stdout += d));
    c.stderr.on("data", (d) => (stderr += d));
    c.on("error", reject);
    c.on("close", (code) => {
      let json: any;
      try { json = JSON.parse(stdout); } catch { json = undefined; }
      resolve({ code, stdout, stderr, json });
    });
    c.stdin.end("");
  });
}

test("queue status --json prints entries in order", async t => {
  const p = makeProject(CONFIG + "issue_tracker: {kind: github, repo: o/r}\n");
  t.after(() => p.store.close());
  commitInit(p.root);
  const fake = fakeGh(join(p.root, "ghbin"), {
    pulls: [{ number: 1, head: "main", base: "main", title: "t", body: "", state: "open", merged: false, sha: "sha", labels: [] }],
  });
  writePr(p.store, p.root, { number: 1, url: "https://github.com/o/r/pull/1", branch: "main", base: "main", rounds: 0, reruns: {} });
  const env = { PATH: `${dirname(fake.bin)}:${p.ctx().env.PATH}` };
  const enqueued = await maestro(p, ["queue", "enqueue", "--report-to", "controller"], { env });
  assert.equal(enqueued.code, 0, enqueued.stderr);
  const status = await maestro(p, ["queue", "status", "--json"], { env });
  assert.equal(status.code, 0, status.stderr);
  assert.equal(status.json.entries.length, 1);
  assert.equal(status.json.entries[0].pr, 1);
  assert.equal(status.json.entries[0].state, "queued");
  assert.ok(status.json.lock);
});

test("queue status without --json prints one line per entry", async t => {
  const p = makeProject(CONFIG + "issue_tracker: {kind: github, repo: o/r}\n");
  t.after(() => p.store.close());
  commitInit(p.root);
  const fake = fakeGh(join(p.root, "ghbin"), {
    pulls: [{ number: 2, head: "main", base: "main", title: "t", body: "", state: "open", merged: false, sha: "sha", labels: [] }],
  });
  writePr(p.store, p.root, { number: 2, url: "https://github.com/o/r/pull/2", branch: "main", base: "main", rounds: 0, reruns: {} });
  const env = { PATH: `${dirname(fake.bin)}:${p.ctx().env.PATH}` };
  await maestro(p, ["queue", "enqueue", "--report-to", "controller"], { env });
  const status = await maestro(p, ["queue", "status"], { env });
  assert.equal(status.code, 0, status.stderr);
  assert.equal(status.stdout.trimEnd(), "#2 queued");
});

test("queue enqueue requires a PR for the worktree", async t => {
  const p = makeProject(CONFIG + "issue_tracker: {kind: github, repo: o/r}\n");
  t.after(() => p.store.close());
  commitInit(p.root);
  const fake = fakeGh(join(p.root, "ghbin"));
  const env = { PATH: `${dirname(fake.bin)}:${p.ctx().env.PATH}` };
  const out = await maestro(p, ["queue", "enqueue", "--report-to", "controller"], { env });
  assert.equal(out.code, 2);
  assert.match(out.stderr, /no PR for this worktree/);
});
