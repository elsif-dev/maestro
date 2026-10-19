import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { fakeMcpWorker } from "../helpers/fake-mcp-worker.ts";
import { fixture, makeProject, until, type Project } from "../helpers/project.ts";

const MAIN = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "cli", "main.ts");

type Out = { code: number | null; stdout: string; stderr: string; json: any };

function miestro(p: Project, args: string[], o: { env?: Record<string, string> } = {}): Promise<Out> {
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
      try {
        json = JSON.parse(stdout);
      } catch {
        json = undefined;
      }
      resolve({ code, stdout, stderr, json });
    });
    c.stdin.end();
  });
}

test("end to end: a fake worker asks, the controller answers, and the worker's report carries the answer", async () => {
  const p = makeProject();
  fakeMcpWorker(p.binDir, "claude", { question: "which db?" });

  const d = await miestro(p, ["dispatch", "ts-writer", "--brief-text", "pick a database", "--detach"]);
  assert.equal(d.code, 0, d.stderr);
  const id = d.json.run_id as string;

  const w = await miestro(p, ["wait", id, "--for", "30"]);
  assert.equal(w.code, 4, w.stderr);
  assert.equal(w.json.questions.length, 1);
  assert.equal(w.json.questions[0].body.includes("which db?"), true);
  const qid = w.json.questions[0].id as string;

  const s = await miestro(p, ["status", id]);
  assert.equal(s.code, 0, s.stderr);
  assert.equal(s.json[0].status, "input_required");

  const a = await miestro(p, ["answer", qid, "--text", "sqlite"]);
  assert.equal(a.code, 0, a.stderr);

  const w2 = await miestro(p, ["wait", id, "--for", "30"]);
  assert.equal(w2.code, 0, w2.stderr);
  assert.equal(w2.json.reports[0].status, "done");
  assert.match(w2.json.reports[0].result, /sqlite/);
});

test("send --kind stop mid-run stops it; the resume digest excludes the stop the runner already acted on", async () => {
  const p = makeProject();
  p.bin("opencode", { stdout: fixture("opencode", "success"), sleep: "forever" });

  const d = await miestro(p, ["dispatch", "explorer", "--brief-text", "look around", "--detach"]);
  assert.equal(d.code, 0, d.stderr);
  const id = d.json.run_id as string;
  await until(() => p.store.getAttempt(id, 1)?.pid);

  const stopSend = await miestro(p, ["send", id, "--kind", "stop", "--text", "stand down"]);
  assert.equal(stopSend.code, 0, stopSend.stderr);

  const w = await miestro(p, ["wait", id, "--for", "30"]);
  assert.equal(w.json.reports[0].status, "stopped", w.stderr);

  const r = await miestro(p, ["resume", id, "--brief-text", "continue the look-around", "--detach"]);
  assert.equal(r.code, 0, r.stderr);
  const resumedId = r.json.run_id as string;

  // Ruling: the runner already acted on the stop, so it doesn't belong in the resume digest.
  const brief = readFileSync(join(p.runsDir, `${resumedId}.brief.md`), "utf8");
  assert.equal(brief, "continue the look-around");
  assert.doesNotMatch(brief, /stand down/);

  await miestro(p, ["stop", resumedId]);
});
