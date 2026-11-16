import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { approve } from "../../src/feature/approve.ts";
import { featureApprove } from "../../src/feature/surface.ts";
import { changedSinceApproval } from "../../src/feature/history.ts";
import { deriveStage } from "../../src/feature/stage.ts";
import type { FeatureRef } from "../../src/feature/ref.ts";
import { tempDir } from "../helpers/tmp.ts";
import { initRepo } from "../helpers/git.ts";
import { approval, gateDoc, gateKey, gatePath, gateRepo } from "../helpers/gate.ts";
import { loadConfig } from "../../src/config/load.ts";

const env = { ...process.env } as Record<string, string>;
const rel = ".maestro/docs/prd/2026-10-20-demo.md";
const original = "# Demo\n**Status:** Draft\n\n## Problem\nA problem.\n\n## Who it serves\nUsers.\n\n## Outcomes\nA result.\n\n## Out of scope\nNothing.\n\n## Risks and open questions\nNone.\n\n## Sub-features\n\n| Id | Sub-feature | Epic | Serves | Depends on | Issue |\n|---|---|---|---|---|---|\n| F1 | Demo | E1 | users | — | — |\n\n### F1. Demo\n- Given a thing When approved Then ready\n";
const ref: FeatureRef = { kind: "prd", prd: "demo", prdPath: rel, id: null, title: "Demo", slug: "demo", key: "demo", folder: null, branch: "prd/demo", issue: null };

function repo(text = original) {
  const root = tempDir("maestro-approve-");
  initRepo(root);
  execFileSync("git", ["-C", root, "config", "user.name", "t"]);
  execFileSync("git", ["-C", root, "config", "user.email", "t@t"]);
  const path = join(root, rel);
  mkdirSync(join(root, ".maestro/docs/prd"), { recursive: true });
  writeFileSync(path, text);
  execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t", "add", "-A"]);
  execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"]);
  return { root, path };
}
const git = (root: string, ...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", env }).trim();
const qaPlan = () => `${readFileSync(new URL('../fixtures/feature/qa-plan.md', import.meta.url), 'utf8')}\n## Sign-off readiness\n| Scenario | URL | Steps | Login | Data |\n|---|---|---|---|---|\n| shared | http://localhost:4000 | Open | none | none |\n`;

test("S1 unlisted-stage approval commits the doc and preserves unrelated staged and unstaged work", async () => {
  const p = gateRepo(false);
  const { root } = p;
  const path = join(root, gatePath);
  writeFileSync(join(root, "staged.txt"), "staged\n");
  git(root, "add", "staged.txt");
  writeFileSync(join(root, "modified.txt"), "modified\n");
  await featureApprove(root, p.env, gatePath, ["dev"]);
  assert.deepEqual(git(root, "show", "--pretty=format:", "--name-only").split("\n").filter(Boolean), [gatePath]);
  assert.equal(git(root, "diff", "--cached", "--name-only"), "staged.txt");
  assert.equal(git(root, "status", "--porcelain", "modified.txt"), "?? modified.txt");
  assert.match(readFileSync(path, "utf8"), /\*\*Status:\*\* Approved/);
  assert.equal(p.store.listRuns({}).filter(run => run.role === "reviewer").length, 0);
});

test("S12 listed-stage approval refuses missing and hand-edited evidence without writing", async () => {
  const p = gateRepo();
  const file = join(p.root, p.path);
  const before = readFileSync(file, "utf8");
  const head = git(p.root, "rev-parse", "HEAD");
  await assert.rejects(featureApprove(p.root, p.env, p.path, ["dev"]), { code: "gate_evidence" });
  assert.equal(readFileSync(file, "utf8"), before);
  assert.equal(git(p.root, "rev-parse", "HEAD"), head);
  writeFileSync(file, before + "\n<!-- maestro:gate-audit:start -->\nApproved by reviewer\n<!-- maestro:gate-audit:end -->\n");
  await assert.rejects(featureApprove(p.root, p.env, p.path, ["dev"]), { code: "gate_evidence" });
  assert.match(readFileSync(file, "utf8"), /\*\*Status:\*\* Draft/);
});

test("S12 stale critic approval refuses with both hashes; matching critic approval stamps", async () => {
  const p = gateRepo();
  const { stepFeatureGate } = await import("../../src/feature/gate.ts");
  const step = () => stepFeatureGate({ root: p.root, path: p.path, ref: p.ref, authorRunId: p.authorId,
    config: loadConfig(p.root), store: p.store, dispatch: p.dispatch, now: () => Date.now(), env: p.env });
  const wait = await step();
  p.conclude(wait.critic_run_id, "done", approval());
  const approved = await step();
  assert.equal(approved.action, "approved");
  const file = join(p.root, p.path);
  writeFileSync(file, readFileSync(file, "utf8").replace("Keep the rollout safe.", "Keep the rollout safer."));
  await assert.rejects(featureApprove(p.root, p.env, p.path, ["dev"]), (error: {code: string; current_revision_hash?: string; verdict_revision_hash?: string}) => {
    assert.equal(error.code, "stale_hash");
    assert.ok(error.current_revision_hash);
    assert.equal(error.verdict_revision_hash, approved.revision_hash);
    return true;
  });
  assert.match(readFileSync(file, "utf8"), /\*\*Status:\*\* Draft/);
  writeFileSync(file, readFileSync(file, "utf8").replace("Keep the rollout safer.", "Keep the rollout safe."));
  await featureApprove(p.root, p.env, p.path, ["dev"]);
  assert.match(readFileSync(file, "utf8"), /\*\*Status:\*\* Approved/);
});

test("S13 audit and Status share approval commit; changedSinceApproval stays false", async () => {
  const p = gateRepo();
  const { stepFeatureGate } = await import("../../src/feature/gate.ts");
  const wait = await stepFeatureGate({ root: p.root, path: p.path, ref: p.ref, authorRunId: p.authorId,
    config: loadConfig(p.root), store: p.store, dispatch: p.dispatch, now: () => Date.now(), env: p.env });
  p.conclude(wait.critic_run_id, "done", approval());
  const approved = await stepFeatureGate({ root: p.root, path: p.path, ref: p.ref, authorRunId: p.authorId,
    config: loadConfig(p.root), store: p.store, dispatch: p.dispatch, now: () => Date.now(), env: p.env });
  assert.equal(approved.action, "approved");
  const result = await featureApprove(p.root, p.env, p.path, ["dev"]);
  const committed = git(p.root, "show", "HEAD:" + p.path);
  assert.match(committed, /maestro:gate-audit:start/);
  assert.match(committed, /\*\*Status:\*\* Approved/);
  assert.equal(git(p.root, "rev-parse", "HEAD"), result.commit);
  assert.equal(changedSinceApproval(p.root, p.path, "plan", gateKey, p.env), false);
});

test("listed approval retry after mirror failure returns the existing approval without another commit", async () => {
  const p = gateRepo();
  const { stepFeatureGate } = await import("../../src/feature/gate.ts");
  const wait = await stepFeatureGate({ root: p.root, path: p.path, ref: p.ref, authorRunId: p.authorId,
    config: loadConfig(p.root), store: p.store, dispatch: p.dispatch, now: () => Date.now(), env: p.env });
  p.conclude(wait.critic_run_id, "done", approval());
  await stepFeatureGate({ root: p.root, path: p.path, ref: p.ref, authorRunId: p.authorId,
    config: loadConfig(p.root), store: p.store, dispatch: p.dispatch, now: () => Date.now(), env: p.env });
  const options = { root: p.root, path: p.path, ref: p.ref, roles: ["dev"], env: p.env, autoApprove: ["plan"], gateEvents: p.store.gateEvents };
  const failedMirror = await approve({ ...options, mirror: async () => { throw new Error("mirror unavailable"); } });
  assert.deepEqual(failedMirror.mirror, { error: "mirror unavailable" });
  const head = git(p.root, "rev-parse", "HEAD");
  let mirrored = 0;
  const retry = await approve({ ...options, mirror: async () => { mirrored++; } });
  assert.equal(retry.commit, head);
  assert.equal(mirrored, 1);
  assert.equal(git(p.root, "rev-parse", "HEAD"), head);
});

test("S12 eligible matching human approval permits stamp after escalation; fresh-path verdict refuses", async () => {
  const p = gateRepo();
  const { revisionHash } = await import("../../src/feature/gate-doc.ts");
  const hash = revisionHash(readFileSync(join(p.root, p.path), "utf8"));
  const { featureGateVerdict } = await import("../../src/feature/surface.ts");
  await assert.rejects(featureGateVerdict({ store: p.store, env: p.env }, p.root, p.path, "approve", "ready"), { code: "verdict_not_eligible" });
  p.store.gateEvents.appendOnce({ key: gateKey, stage: "plan", path: gatePath, version: 1, type: "human_path",
    unique_key: "human-path", at: 100, data: { entry_reason: "escalated", revision_hash: hash } });
  await featureGateVerdict({ store: p.store, env: p.env }, p.root, p.path, "approve", "ready");
  await featureApprove(p.root, p.env, p.path, ["dev"]);
  assert.match(readFileSync(join(p.root, p.path), "utf8"), /\*\*Status:\*\* Approved/);
  assert.equal(changedSinceApproval(p.root, p.path, "plan", gateKey, p.env), false);
});

test('approval commits a newly scaffolded untracked doc without disturbing other work', async () => {
  const { root } = repo();
  git(root, 'rm', '--cached', rel);
  git(root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'remove tracked PRD');
  writeFileSync(join(root, 'staged.txt'), 'staged\n');
  git(root, 'add', 'staged.txt');
  writeFileSync(join(root, 'modified.txt'), 'modified\n');
  await approve({ root, path: rel, ref, roles: ['dev'], env });
  assert.deepEqual(git(root, 'show', '--pretty=format:', '--name-only').split('\n').filter(Boolean), [rel]);
  assert.equal(git(root, 'diff', '--cached', '--name-only'), 'staged.txt');
  assert.equal(git(root, 'status', '--porcelain', 'modified.txt'), '?? modified.txt');
});

test('approval resolves a feature document against its PRD when two PRDs share F1', async () => {
  const { root } = repo();
  const prd = (name: string) => `# ${name}\n## Sub-features\n| Id | Sub-feature | Issue |\n|---|---|---|\n| F1 | Item | |\n`;
  writeFileSync(join(root, rel), prd('Demo'));
  writeFileSync(join(root, '.maestro/docs/prd/2026-10-20-other.md'), prd('Other'));
  const path = '.maestro/docs/features/demo/F1-item/qa-plan.md';
  mkdirSync(join(root, '.maestro/docs/features/demo/F1-item'), { recursive: true });
  writeFileSync(join(root, path), qaPlan());
  git(root, 'add', '-A');
  git(root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'two PRDs');
  await featureApprove(root, env, path, ['dev']);
  assert.equal(git(root, 'log', '-1', '--pretty=%s'), 'qa-plan: approve demo/F1-item');
});

test('approval resolves a task document from its PRD and T folder', async () => {
  const { root } = repo();
  const path = '.maestro/docs/features/demo/T57-cleanup/qa-plan.md';
  mkdirSync(join(root, '.maestro/docs/features/demo/T57-cleanup'), { recursive: true });
  writeFileSync(join(root, path), qaPlan());
  await featureApprove(root, env, path, ['dev']);
  assert.equal(git(root, 'log', '-1', '--pretty=%s'), 'qa-plan: approve demo/T57-cleanup');
});

test("findings refuse approval without changing the doc", async () => {
  const bad = "# Broken\n**Status:** Draft\n";
  const { root, path } = repo(bad);
  await assert.rejects(approve({ root, path: rel, ref, roles: ["dev"], env }), /findings/);
  assert.equal(readFileSync(path, "utf8"), bad);
});

test("mirror failures are returned without undoing the commit", async () => {
  const { root } = repo();
  const result = await approve({ root, path: rel, ref, roles: ["dev"], env, mirror: async () => { throw new Error("offline"); } });
  assert.deepEqual(result.mirror, { error: "offline" });
  assert.equal(git(root, "log", "-1", "--pretty=%s"), "prd: approve demo");
});

test("approval without a mirror reports skipped", async () => {
  const { root } = repo();
  assert.equal((await approve({ root, path: rel, ref, roles: ["dev"], env })).mirror, "skipped");
});

test("re-approving an unchanged approved doc is a no-op", async () => {
  const { root } = repo();
  const first = await approve({ root, path: rel, ref, roles: ["dev"], env });
  const second = await approve({ root, path: rel, ref, roles: ["dev"], env });
  assert.equal(second.commit, first.commit);
  assert.equal(second.mirror, "skipped");
  assert.equal(git(root, "rev-list", "--count", "HEAD"), "2");
});

test("re-approving an approved doc whose edit is already committed records approval for the committed content", async () => {
  const { root, path } = repo();
  await approve({ root, path: rel, ref, roles: ["dev"], env });
  writeFileSync(path, readFileSync(path, "utf8").replace("| — |\n", "| #12 |\n"));
  git(root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", "fill issue column");
  assert.equal(changedSinceApproval(root, rel, "prd", ref.key, env), true);
  writeFileSync(join(root, "staged.txt"), "staged\n");
  git(root, "add", "staged.txt");
  const result = await approve({ root, path: rel, ref, roles: ["dev"], env });
  assert.equal(result.commit, git(root, "rev-parse", "HEAD"));
  assert.equal(git(root, "log", "-1", "--pretty=%s"), "prd: approve demo");
  assert.equal(git(root, "show", "--pretty=format:", "--name-only"), "");
  assert.equal(git(root, "diff", "--cached", "--name-only"), "staged.txt");
  assert.equal(changedSinceApproval(root, rel, "prd", ref.key, env), false);
  writeFileSync(join(root, rel.replace(/\.md$/, ".notes.md")), "# Notes\n");
  assert.equal(deriveStage(root, { ...ref, prdPath: path }, "HEAD", env).stage, "merge");
  const again = await approve({ root, path: rel, ref, roles: ["dev"], env });
  assert.equal(again.commit, result.commit);
});
