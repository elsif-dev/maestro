import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Writable } from "node:stream";
import { test } from "node:test";
import { main } from "../../src/cli/main.ts";
import { revisionHash } from "../../src/feature/gate-doc.ts";
import { approval, gateKey, gatePath, gateRepo } from "../helpers/gate.ts";

async function cli(p: ReturnType<typeof gateRepo>, ...args: string[]) {
  let stdout = "", stderr = "";
  const stream = (write: (value: string) => void) => new Writable({ write(chunk, _encoding, done) { write(chunk.toString()); done(); } });
  const code = await main(["feature", ...args], { cwd: p.root, env: p.env,
    stdout: stream(value => stdout += value), stderr: stream(value => stderr += value) });
  return { code, stdout, stderr };
}

test("feature gate renders the shared approved envelope as labels and JSON", async () => {
  const p = gateRepo();
  const hash = revisionHash(readFileSync(join(p.root, gatePath), "utf8"));
  p.store.gateEvents.appendOnce({ key: gateKey, stage: "plan", path: gatePath, version: 1, type: "round", unique_key: "round-1",
    at: 100, data: { round_number: 1, revision_hash: hash, outcome: "approve", findings: [], strongest_objection: "Delivery risk",
      same_runtime: true, critic_run_id: "critic-1", attempt_run_ids: ["critic-1"] } });
  const plain = await cli(p, "gate", gatePath);
  assert.equal(plain.code, 0, plain.stderr);
  assert.match(plain.stdout, /^ACTION: approved\nNEXT: /);
  assert.match(plain.stdout, /FEATURE: demo\/F2-gate\nSTAGE: plan\nREVISION: sha256:[0-9a-f]{64}\nROUNDS: 1 of 3/);
  assert.match(plain.stdout, /SAME RUNTIME: yes — critic and author used the same runtime/);
  const structured = await cli(p, "gate", gatePath, "--json");
  assert.equal(structured.code, 0, structured.stderr);
  assert.deepEqual(JSON.parse(structured.stdout), { feature_key: gateKey, stage: "plan", path: gatePath,
    revision_hash: hash, round_count: 1, action: "approved", same_runtime: true, strongest_objection: "Delivery risk" });
});

test("F5 S13 feature gate-ask accepts gate documents and reports idempotent JSON", async () => {
  const p = gateRepo(false);
  for (const [path, stage] of [[".maestro/docs/features/demo/F2-gate/architecture.md", "hld"],
    [".maestro/docs/features/demo/F2-gate/qa-plan.md", "qa-plan"], [gatePath, "plan"]] as const) {
    const first = await cli(p, "gate-ask", path, "--json");
    assert.equal(first.code, 0, first.stderr);
    assert.deepEqual(JSON.parse(first.stdout), { feature_key: gateKey, stage, path,
      revision_hash: revisionHash(readFileSync(join(p.root, path), "utf8"), path), recorded: true });
    const again = await cli(p, "gate-ask", path, "--json");
    assert.equal(again.code, 0, again.stderr);
    assert.equal(JSON.parse(again.stdout).recorded, false);
  }
});

test("feature gate errors retain code and fields in plain text and JSON", async () => {
  const p = gateRepo(false);
  const plain = await cli(p, "gate", gatePath, "--author-run", p.authorId);
  assert.equal(plain.code, 1);
  assert.match(plain.stderr, /ERROR \[unlisted_stage\]:.*\nPATH: /);
  const structured = await cli(p, "gate", gatePath, "--author-run", p.authorId, "--json");
  assert.equal(structured.code, 1);
  assert.deepEqual(JSON.parse(structured.stdout).error.code, "unlisted_stage");
  assert.equal(JSON.parse(structured.stdout).error.path, gatePath);
});

test("feature gate-verdict records the human change request and renders its revision", async () => {
  const p = gateRepo();
  const hash = revisionHash(readFileSync(join(p.root, gatePath), "utf8"));
  p.store.gateEvents.appendOnce({ key: gateKey, stage: "plan", path: gatePath, version: 1, type: "escalation", unique_key: "escalation",
    at: 100, data: { revision_hash: hash, author_position: "Author position", critic_position: "Critic position",
      open_blocking_findings: ["Missing check"], strongest_objection: "Rollback risk" } });
  const plain = await cli(p, "gate-verdict", gatePath, "--verdict", "changes-requested", "--reason", "Add a check");
  assert.equal(plain.code, 0, plain.stderr);
  assert.match(plain.stdout, new RegExp(`^VERDICT: changes-requested\\nREVISION: sha256:${hash}\\nPATH: human_path`));
  const structured = await cli(p, "gate-verdict", gatePath, "--verdict", "changes-requested", "--reason", "Add a check", "--json");
  assert.equal(structured.code, 0, structured.stderr);
  assert.equal(JSON.parse(structured.stdout).action, "human_verdict");
});

test("feature approve renders check, matching gate hash, status, and commit for a listed stage", async () => {
  const p = gateRepo();
  const hash = revisionHash(readFileSync(join(p.root, gatePath), "utf8"));
  p.store.gateEvents.appendOnce({ key: gateKey, stage: "plan", path: gatePath, version: 1, type: "round", unique_key: "round-1",
    at: 100, data: { round_number: 1, revision_hash: hash, outcome: "approve", findings: [], strongest_objection: "Risk",
      same_runtime: false, critic_run_id: "critic-1", attempt_run_ids: ["critic-1"] } });
  const result = await cli(p, "approve", gatePath);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`^CHECK: passed\\nGATE: approved for sha256:${hash}\\nSTATUS: Approved\\nCOMMIT: [0-9a-f]+`));
  const committedHash = revisionHash(readFileSync(join(p.root, gatePath), "utf8"));
  assert.equal(result.stdout.match(/GATE: approved for sha256:([0-9a-f]{64})/)?.[1], committedHash);
});

test("feature gate renders wait with its critic run", async () => {
  const p = gateRepo();
  const hash = revisionHash(readFileSync(join(p.root, gatePath), "utf8"));
  const attemptKey = "waiting-critic";
  const run = await p.dispatch({ tags: { gate_attempt: attemptKey, reviews: p.authorId } });
  p.store.gateEvents.appendOnce({ key: gateKey, stage: "plan", path: gatePath, version: 1, type: "attempt_reserved", unique_key: "round-1-attempt-1",
    at: 100, data: { round_number: 1, attempt_number: 1, attempt_key: attemptKey, author_run_id: p.authorId, revision_hash: hash } });
  const result = await cli(p, "gate", gatePath);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`^ACTION: wait\\nNEXT: maestro wait ${run.run_id}, then run maestro feature gate ${gatePath}\\n`));
  assert.match(result.stdout, new RegExp(`CRITIC RUN: ${run.run_id}`));
});

test("feature gate renders blocking findings for revise", async () => {
  const p = gateRepo();
  const hash = revisionHash(readFileSync(join(p.root, gatePath), "utf8"));
  p.store.gateEvents.appendOnce({ key: gateKey, stage: "plan", path: gatePath, version: 1, type: "round", unique_key: "round-1",
    at: 100, data: { round_number: 1, revision_hash: hash, outcome: "blocked", findings: [{ text: "Add rollback check", blocking: true, reason: "missing_requirement" }],
      strongest_objection: "Rollback risk", same_runtime: false, critic_run_id: "critic-1", attempt_run_ids: ["critic-1"] } });
  const result = await cli(p, "gate", gatePath);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /^ACTION: revise\nNEXT: /);
  assert.match(result.stdout, /BLOCKING FINDINGS:\n  - \[blocking: missing_requirement\] Add rollback check/);
});

test("feature gate renders escalation positions and objection", async () => {
  const p = gateRepo();
  const hash = revisionHash(readFileSync(join(p.root, gatePath), "utf8"));
  for (let round = 1; round <= 3; round++) p.store.gateEvents.appendOnce({ key: gateKey, stage: "plan", path: gatePath,
    version: 1, type: "round", unique_key: `round-${round}`, at: round,
    data: { round_number: round, revision_hash: hash, outcome: "blocked", findings: [{ text: "Missing rollback check", blocking: true, reason: "correctness" }],
      strongest_objection: "Unsafe rollback", same_runtime: false, critic_run_id: `critic-${round}`, attempt_run_ids: [`critic-${round}`] } });
  const result = await cli(p, "gate", gatePath);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /^ACTION: escalate\nNEXT: /);
  assert.match(result.stdout, /AUTHOR POSITION: Author submitted /);
  assert.match(result.stdout, /CRITIC POSITION: Missing rollback check/);
  assert.match(result.stdout, /OPEN BLOCKING FINDING: Missing rollback check/);
  assert.match(result.stdout, /STRONGEST OBJECTION: Unsafe rollback/);
});

test("feature gate renders the durable human path", async () => {
  const p = gateRepo();
  const hash = revisionHash(readFileSync(join(p.root, gatePath), "utf8"));
  p.store.gateEvents.appendOnce({ key: gateKey, stage: "plan", path: gatePath, version: 1, type: "human_path", unique_key: "human-path",
    at: 100, data: { revision_hash: hash, reason: "Person requested changes" } });
  const result = await cli(p, "gate", gatePath);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /^ACTION: human_path\nNEXT: present the revised document to the person; do not launch a critic/);
  assert.match(result.stdout, /ENTRY REASON: Person requested changes/);
});

test("feature gate renders resubmit with the previous revision", async () => {
  const p = gateRepo();
  const oldHash = revisionHash(readFileSync(join(p.root, gatePath), "utf8"));
  const attemptKey = "stale-critic";
  const run = await p.dispatch({ tags: { gate_attempt: attemptKey, reviews: p.authorId } });
  p.conclude(run.run_id, "done", approval());
  p.store.gateEvents.appendOnce({ key: gateKey, stage: "plan", path: gatePath, version: 1, type: "attempt_reserved", unique_key: "round-1-attempt-1",
    at: 100, data: { round_number: 1, attempt_number: 1, attempt_key: attemptKey, author_run_id: p.authorId, revision_hash: oldHash } });
  writeFileSync(join(p.root, gatePath), readFileSync(join(p.root, gatePath), "utf8") + "\nUpdated plan.\n");
  const result = await cli(p, "gate", gatePath);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /^ACTION: resubmit\nNEXT: /);
  assert.match(result.stdout, new RegExp(`PREVIOUS REVISION: sha256:${oldHash}`));
});

test("feature gate-verdict approve renders the human verdict without a path label", async () => {
  const p = gateRepo();
  const hash = revisionHash(readFileSync(join(p.root, gatePath), "utf8"));
  p.store.gateEvents.appendOnce({ key: gateKey, stage: "plan", path: gatePath, version: 1, type: "escalation", unique_key: "escalation",
    at: 100, data: { revision_hash: hash, author_position: "Author", critic_position: "Critic",
      open_blocking_findings: [], strongest_objection: "Risk" } });
  const result = await cli(p, "gate-verdict", gatePath, "--verdict", "approve", "--reason", "Reviewed");
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, `VERDICT: approve\nREVISION: sha256:${hash}\n`);
});

test("other feature commands reject gate-only flags", async () => {
  const p = gateRepo();
  for (const args of [["resolve", "F2", "--author-run", p.authorId], ["stage", "F2", "--verdict", "approve"],
    ["check", gatePath, "--reason", "typo"], ["new", "plan", "F2", "--json"]]) {
    const result = await cli(p, ...args);
    assert.equal(result.code, 2, `${args.join(" ")}: ${result.stderr}`);
    assert.match(result.stderr, /is not valid for feature/);
  }
});
