import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { openStore } from "../../src/store/sqlite.ts";
import type { Attempt, Run } from "../../src/store/store.ts";
import { runAttempt } from "../../src/runner/run.ts";
import { fakeBin } from "../helpers/fake-bin.ts";

function setup(runtime: string, stdout: string, status = 0) {
  const dir = mkdtempSync(join(tmpdir(), "maestro-view-"));
  const store = openStore(join(dir, "maestro.db"));
  fakeBin(dir, "fake", { stdout, status });
  const log = join(dir, "r1.1.jsonl");
  const run: Run = { id: "r1", role: "explorer", requested_tier: "cheap", label: "test", tags: {}, brief_path: "", checkout: dir, cwd: dir, timeout_s: 30, deadline_at: Date.now() + 30_000, created_at: Date.now(), status: "pending" };
  const attempt: Attempt = { run_id: "r1", n: 1, tier: "cheap", runtime, model: "m", argv: [join(dir, "fake")], env: { PATH: process.env.PATH ?? "" }, mux: "none", launched_at: Date.now(), log_path: log };
  store.insertRun(run);
  store.insertAttempt(attempt);
  let output = "";
  const view = new Writable({ write(chunk, _encoding, callback) { output += chunk.toString(); callback(); } });
  return { dir, store, log, view, output: () => output };
}

test("live view renders tool, message, usage, start and exit while preserving worker stdout bytes", async () => {
  const events = [
    { type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { path: "/x" } }, { type: "text", text: "hello there" }] } },
    { type: "result", usage: { input_tokens: 12, output_tokens: 3 } },
  ].map((event) => JSON.stringify(event)).join("\n") + "\n";
  const s = setup("claude", events);
  assert.equal(await runAttempt({ store: s.store, runId: "r1", n: 1, now: Date.now, view: s.view }), 0);
  assert.match(s.output(), /started/);
  assert.match(s.output(), /→ Read/);
  assert.match(s.output(), /hello there/);
  assert.match(s.output(), /done: in 12/);
  assert.match(s.output(), /exit.*0/i);
  assert.deepEqual(readFileSync(s.log), Buffer.from(events));
});

test("unknown runtime displays only start and exit lines", async () => {
  const s = setup("mystery", "opaque\n");
  assert.equal(await runAttempt({ store: s.store, runId: "r1", n: 1, now: Date.now, view: s.view }), 0);
  const lines = s.output().trim().split("\n");
  assert.equal(lines.length, 2);
  assert.match(lines[0]!, /start/i);
  assert.match(lines[1]!, /exit/i);
});

test("view write errors do not change worker exit code", async () => {
  const s = setup("claude", "{}\n", 7);
  const throwing = new Writable({ write() { throw new Error("view unavailable"); } });
  throwing.on("error", () => {});
  assert.equal(await runAttempt({ store: s.store, runId: "r1", n: 1, now: Date.now, view: throwing }), 7);
});

test("synchronous spawn failure still prints an exit line", async () => {
  const s = setup("claude", "");
  assert.ok(s.store.casAttempt("r1", 1, {}, { argv: [null as unknown as string] }));
  assert.equal(await runAttempt({ store: s.store, runId: "r1", n: 1, now: Date.now, view: s.view }), 127);
  assert.match(s.output(), /exit.*127/i);
});

test("worker stdout with invalid UTF-8 is byte-identical in the log", async () => {
  const s = setup("claude", "");
  const fake = join(s.dir, "fake");
  writeFileSync(fake, "#!/usr/bin/env node\nprocess.stdout.write(Buffer.from([0xff, 0x00, 0x80]));\n");
  chmodSync(fake, 0o755);
  assert.equal(await runAttempt({ store: s.store, runId: "r1", n: 1, now: Date.now }), 0);
  assert.deepEqual(readFileSync(s.log), Buffer.from([0xff, 0x00, 0x80]));
});
