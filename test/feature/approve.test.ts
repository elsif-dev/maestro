import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { approve } from "../../src/feature/approve.ts";
import { featureApprove } from "../../src/feature/surface.ts";
import { approvalCommit, changedSinceApproval } from "../../src/feature/history.ts";
import { deriveStage } from "../../src/feature/stage.ts";
import type { FeatureRef } from "../../src/feature/ref.ts";
import { tempDir } from "../helpers/tmp.ts";
import { initRepo } from "../helpers/git.ts";
import { hashRenderables } from "../../src/ux/renderables.ts";
import type { GateEvent } from "../../src/feature/ux-gate.ts";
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

test("F12 S6 forged pre-opt-in source alone cannot authorize listed-stage approval", async () => {
  const p = gateRepo();
  try {
    const { revisionHash } = await import("../../src/feature/gate-doc.ts");
    const hash = revisionHash(readFileSync(join(p.root, p.path), "utf8"), p.path);
    p.store.gateEvents.appendOnce({ key: gateKey, stage: "plan", path: gatePath, version: 1,
      type: "human_verdict", unique_key: "forged-pre-opt-in", at: 10, revision_hash: hash,
      data: { verdict: "approve", reason: "forged", source: "pre-opt-in ask", path_reason: "pre-opt-in ask", revision_hash: hash } });
    const before = readFileSync(join(p.root, p.path), "utf8");
    const head = git(p.root, "rev-parse", "HEAD");
    let failure: unknown;
    try { await featureApprove(p.root, p.env, p.path, ["dev"]); } catch (error) { failure = error; }
    assert.equal(readFileSync(join(p.root, p.path), "utf8"), before);
    assert.equal(git(p.root, "rev-parse", "HEAD"), head);
    assert.equal((failure as { code?: string } | undefined)?.code, "gate_evidence");
  } finally { p.store.close(); }
});

test("F12 S6 classified pre-opt-in approval requires both source and path_reason", async () => {
  const p = gateRepo();
  try {
    const hash = (await import("../../src/feature/gate-doc.ts")).revisionHash(readFileSync(join(p.root, p.path), "utf8"), p.path);
    p.store.gateEvents.appendOnce({ key: gateKey, stage: "plan", path: gatePath, version: 1,
      type: "human_verdict", unique_key: "classified-with-wrong-source", at: 2, revision_hash: hash,
      data: { verdict: "approve", reason: "approved", source: "escalated", revision_hash: hash } });
    await assert.rejects(approve({ root: p.root, path: p.path, ref: p.ref, roles: ["dev"], env: p.env,
      autoApprove: ["plan"], gateEvents: p.store.gateEvents, preOptInClassification: () => true }), { code: "gate_evidence" });
  } finally { p.store.close(); }
});

test("F12 S7 classification store error prevents feature approval and leaves the document Draft", async () => {
  const p = gateRepo();
  try {
    p.store.gateEvents.appendOnce({ key: gateKey, stage: "plan", path: gatePath, version: 1,
      type: "gate_start", unique_key: "broken-classification-read", at: 1, data: { revision_hash: "broken" } });
    const db = new DatabaseSync(p.storePath);
    try {
      const updated = Number(db.prepare("UPDATE gate_events SET version = 2 WHERE unique_key = ?")
        .run("broken-classification-read").changes);
      assert.equal(updated, 1);
    } finally { db.close(); }
    const before = readFileSync(join(p.root, p.path), "utf8");
    const head = git(p.root, "rev-parse", "HEAD");
    let failure: unknown;
    try { await featureApprove(p.root, p.env, p.path, ["dev"]); } catch (error) { failure = error; }
    assert.equal(readFileSync(join(p.root, p.path), "utf8"), before);
    assert.equal(git(p.root, "rev-parse", "HEAD"), head);
    assert.equal((failure as { code?: string } | undefined)?.code, "pre_opt_in_classification");
  } finally { p.store.close(); }
});

test('featureApprove leaves the UX gate store unopened for a PRD', async () => {
  const { root } = repo();
  const db = join(root, '.maestro/maestro.db');
  assert.equal(existsSync(db), false);
  const result = await featureApprove(root, env, rel, ['dev']);
  assert.equal(result.type, 'prd');
  assert.equal(existsSync(db), false);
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

test('F10 S4-S6 approval records all nested renderables, is idempotent, and refuses digest races', async () => {
  const { recordUxApproval } = await import('../../src/feature/ux-gate.ts');
  const events: Record<string, unknown>[] = [];
  const firstByUnique = new Map<string, Record<string, unknown>>();
  const calls: unknown[][] = [];
  const port = {
    forGate: (...args: unknown[]) => { calls.push(args); return [...events]; },
    appendOnce: (event: Record<string, unknown>) => {
      const key = String(event.unique_key);
      const existing = firstByUnique.get(key);
      if (existing) return existing;
      firstByUnique.set(key, event);
      events.push(event);
      return event;
    },
  };
  const identity = { events: port, featureKey: 'demo/F1-feature', docPath: './.maestro/docs/features/demo/F1-feature/ux.md' };
  const exactFiles = [
    { path: 'nested/unlinked.ansi', sha256: 'a'.repeat(64) },
    { path: 'nested/screen.html', sha256: 'b'.repeat(64) },
  ];
  const first = recordUxApproval({ ...identity, commit: 'abc123', digest: 'digest-one', files: exactFiles, at: 1_767_225_600_000 });
  const replay = recordUxApproval({ ...identity, commit: 'abc123', digest: 'digest-one', files: exactFiles, at: 1_767_312_000_000 });
  assert.equal(first, replay);
  assert.equal(events.length, 1);
  assert.equal(events[0]!.at, 1_767_225_600_000);
  assert.deepEqual(calls[0], ['demo/F1-feature', 'ux', '.maestro/docs/features/demo/F1-feature/ux.md']);
  assert.deepEqual(events[0]!.data, { digest: 'digest-one', files: exactFiles });

  recordUxApproval({ ...identity, commit: 'def456', digest: 'digest-two', files: [...exactFiles, { path: 'new.txt', sha256: 'c'.repeat(64) }], at: 1_767_398_400_000 });
  assert.equal(events.length, 2);
  assert.equal(events[1]!.unique_key, 'ux_approval:def456');
  assert.deepEqual((events[1]!.data as { files: unknown[] }).files.at(-1), { path: 'new.txt', sha256: 'c'.repeat(64) });

  assert.throws(() => recordUxApproval({ ...identity, commit: 'race', digest: 'before', currentDigest: 'after', files: exactFiles, at: 1_767_484_800_000 }), /digest changed|drift/i);
  assert.equal(events.some((event) => event.unique_key === 'ux_approval:race'), false);
});

test('F10 S4-S6 approve records the committed UX document and exact renderable set', async () => {
  const { root } = repo();
  const path = '.maestro/docs/features/demo/F1-demo/ux.md';
  const mockups = join(root, '.maestro/docs/features/demo/F1-demo/mockups');
  mkdirSync(join(mockups, 'nested'), { recursive: true });
  writeFileSync(join(mockups, 'screen.html'), '<h1>screen</h1>');
  writeFileSync(join(mockups, 'nested/unlinked.ansi'), '\u001b[31merror\u001b[0m');
  writeFileSync(join(root, path), '# UX\n**Status:** Draft\n\n## Flows\nReview.\n\n## Screens and states\n- Screen: `mockups/screen.html`\n\n## Accessibility\nKeyboard.\n');
  const rows: GateEvent[] = [];
  const events = {
    forGate: () => [...rows],
    appendOnce: (event: GateEvent) => {
      const prior = rows.find((row) => row.unique_key === event.unique_key);
      if (prior) return prior;
      rows.push(event);
      return event;
    },
  };
  const featureRef: FeatureRef = { ...ref, kind: 'feature', folder: '.maestro/docs/features/demo/F1-demo', key: 'demo/F1-demo', id: 'F1' };
  rows.push({ key: featureRef.key, stage: 'ux', path, version: 1, type: 'gate_start', unique_key: 'gate_start', at: 1, data: {} });
  const expected = hashRenderables(mockups);
  const result = await approve({ root, path, ref: featureRef, roles: ['dev'], env, events, now: () => 1_767_225_600_000 });
  assert.deepEqual(result.ux_approval, { digest: expected.digest, files: 2 });
  assert.equal(rows.find((row) => row.type === 'ux_approval')?.revision_hash, result.commit);
  assert.deepEqual(rows.find((row) => row.type === 'ux_approval')?.data, expected);
  assert.equal(rows.filter((row) => row.type === 'gate_start').length, 1);
  assert.equal(git(root, 'log', '-1', '--pretty=%s'), 'ux: approve demo/F1-demo');
  const again = await approve({ root, path, ref: featureRef, roles: ['dev'], env, events, now: () => 1_767_312_000_000 });
  assert.equal(again.commit, result.commit);
  assert.equal(rows.filter((row) => row.type === 'ux_approval').length, 1);
  writeFileSync(join(mockups, 'nested/unlinked.ansi'), '\u001b[33mchanged\u001b[0m');
  const later = await approve({ root, path, ref: featureRef, roles: ['dev'], env, events, now: () => 1_767_398_400_000 });
  assert.notEqual(later.commit, result.commit);
  assert.equal(rows.filter((row) => row.type === 'ux_approval').length, 2);
  assert.equal(rows.at(-1)?.revision_hash, later.commit);
  assert.equal(later.ux_approval?.digest, hashRenderables(mockups).digest);
});

test('#297 approve accepts a started UX gate whose prose ux.md has no mockups folder', async () => {
  const { root } = repo();
  const folder = '.maestro/docs/features/demo/F1-demo';
  const path = `${folder}/ux.md`;
  mkdirSync(join(root, folder), { recursive: true });
  writeFileSync(join(root, path), '# UX\n**Status:** Draft\n\n## Flows\nReview.\n\n## Screens and states\nProse only.\n\n## Accessibility\nKeyboard.\n');
  const rows: GateEvent[] = [];
  const events = {
    forGate: () => [...rows],
    appendOnce: (event: GateEvent) => rows.find((row) => row.unique_key === event.unique_key) ?? (rows.push(event), event),
  };
  const featureRef: FeatureRef = { ...ref, kind: 'feature', folder, key: 'demo/F1-demo', id: 'F1' };
  rows.push({ key: featureRef.key, stage: 'ux', path, version: 1, type: 'gate_start', unique_key: 'gate_start', at: 1, data: {} });
  const result = await approve({ root, path, ref: featureRef, roles: ['dev'], env, events, now: () => 1_767_225_600_000 });
  assert.equal(existsSync(join(root, folder, 'mockups')), false);
  assert.equal(result.ux_approval?.files, 0);
  assert.equal(rows.find((row) => row.type === 'ux_approval')?.revision_hash, result.commit);
  assert.match(readFileSync(join(root, path), 'utf8'), /\*\*Status:\*\* Approved/);
});

test('featureApprove records UX approval with the shared store while a legacy adapter has no events', async () => {
  const { gateEventsFromStore } = await import('../../src/feature/ux-gate.ts');
  assert.equal(gateEventsFromStore({}), undefined);
  const { root } = repo();
  const path = '.maestro/docs/features/demo/F1-demo/ux.md';
  const mockups = join(root, '.maestro/docs/features/demo/F1-demo/mockups');
  mkdirSync(mockups, { recursive: true });
  writeFileSync(join(mockups, 'screen.html'), '<h1>screen</h1>');
  writeFileSync(join(root, path), '# UX\n**Status:** Draft\n\n## Flows\nReview.\n\n## Screens and states\n- Screen: `mockups/screen.html`\n\n## Accessibility\nKeyboard.\n');
  const { openStore } = await import('../../src/store/sqlite.ts');
  const seed = openStore(join(root, '.maestro/maestro.db'));
  try {
    seed.gateEvents.appendOnce({ key: 'demo/F1-demo', stage: 'ux', path, version: 1, type: 'gate_start', unique_key: 'gate_start', at: 1, data: {} });
  } finally { seed.close(); }
  const result = await featureApprove(root, env, path, ['dev']);
  assert.equal(result.type, 'ux');
  assert.equal(result.ux_approval?.files, 1);
  const store = openStore(join(root, '.maestro/maestro.db'));
  try {
    assert.deepEqual(store.gateEvents.forGate('demo/F1-demo', 'ux', path).map((row) => row.type), ['gate_start', 'ux_approval']);
  } finally { store.close(); }
  assert.match(readFileSync(join(root, path), 'utf8'), /\*\*Status:\*\* Approved/);
});

test('F10 S6 approve refuses a renderable change before writing Approved or approval evidence', async () => {
  const { root } = repo();
  const path = '.maestro/docs/features/demo/F1-demo/ux.md';
  const mockups = join(root, '.maestro/docs/features/demo/F1-demo/mockups');
  mkdirSync(mockups, { recursive: true });
  const frame = join(mockups, 'frame.txt');
  writeFileSync(frame, 'before');
  const draft = '# UX\n**Status:** Draft\n\n## Flows\nReview.\n\n## Screens and states\n- Frame: `mockups/frame.txt`\n\n## Accessibility\nKeyboard.\n';
  writeFileSync(join(root, path), draft);
  const rows: GateEvent[] = [];
  let eventReads = 0;
  const events = {
    forGate: () => {
      // Change the renderable after classification reads the events, before the digest check.
      if (++eventReads === 2) writeFileSync(frame, 'after');
      return [...rows];
    },
    appendOnce: (event: GateEvent) => {
      rows.push(event);
      return event;
    },
  };
  const featureRef: FeatureRef = { ...ref, kind: 'feature', folder: '.maestro/docs/features/demo/F1-demo', key: 'demo/F1-demo', id: 'F1' };
  rows.push({ key: featureRef.key, stage: 'ux', path, version: 1, type: 'gate_start', unique_key: 'gate_start', at: 1, data: {} });
  await assert.rejects(approve({ root, path, ref: featureRef, roles: ['dev'], env, events }), /mockup drift during UX approval/);
  assert.equal(readFileSync(join(root, path), 'utf8'), draft);
  assert.equal(rows.some((row) => row.type === 'ux_approval'), false);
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

const f13Folder = '.maestro/docs/features/demo/F1-demo';
const f13UxPath = `${f13Folder}/ux.md`;
const f13ArchPath = `${f13Folder}/architecture.md`;
const f13Ref: FeatureRef = { ...ref, kind: 'feature', folder: f13Folder, key: 'demo/F1-demo', id: 'F1' };
const f13ProseUx = '# UX\n**Status:** Draft\n\n## Flows\nReview.\n\n## Screens and states\n\nProse only.\n\n## Accessibility\nKeyboard.\n';
const f13RenderedUx = '# UX\n**Status:** Draft\n\n## Flows\nReview.\n\n## Screens and states\n- Screen: `mockups/screen.html`\n\n## Accessibility\nKeyboard.\n';

function f13Port(initial: GateEvent[] = []) {
  const rows = [...initial];
  const port = {
    forGate: () => [...rows],
    appendOnce: (event: GateEvent) => {
      const prior = rows.find((row) => row.unique_key === event.unique_key);
      if (prior) return prior;
      rows.push(event);
      return event;
    },
  };
  return { rows, port };
}

test('F13 S3 prose approval commits ux.md without hashing, gate_start or ux_approval', async () => {
  const { root } = repo();
  mkdirSync(join(root, f13Folder, 'mockups'), { recursive: true });
  writeFileSync(join(root, f13UxPath), f13ProseUx);
  const { rows, port } = f13Port();
  const result = await approve({ root, path: f13UxPath, ref: f13Ref, roles: ['dev'], env, events: port, now: () => 1000 });
  assert.match(readFileSync(join(root, f13UxPath), 'utf8'), /\*\*Status:\*\* Approved/);
  assert.equal(result.ux_approval, undefined);
  assert.deepEqual(rows, []);
  assert.equal(git(root, 'log', '-1', '--pretty=%s'), 'ux: approve demo/F1-demo');
});

test('F13 S3 reopening a prose ux.md and reapproving creates only a new plain approval commit', async () => {
  const { root } = repo();
  mkdirSync(join(root, f13Folder, 'mockups'), { recursive: true });
  writeFileSync(join(root, f13UxPath), f13ProseUx);
  const { rows, port } = f13Port();
  const first = await approve({ root, path: f13UxPath, ref: f13Ref, roles: ['dev'], env, events: port, now: () => 1000 });
  const firstSha = git(root, 'rev-parse', 'HEAD');
  const reopened = f13ProseUx.replace('Prose only.', 'Revised prose after review.');
  writeFileSync(join(root, f13UxPath), reopened);
  const again = await approve({ root, path: f13UxPath, ref: f13Ref, roles: ['dev'], env, events: port, now: () => 2000 });
  assert.notEqual(again.commit, first.commit);
  assert.notEqual(git(root, 'rev-parse', 'HEAD'), firstSha);
  assert.equal(again.ux_approval, undefined);
  assert.deepEqual(rows, []);
  assert.equal(git(root, 'log', '-1', '--pretty=%s'), 'ux: approve demo/F1-demo');
});

test('F13 S3 an unchanged valid prose approval stays on its existing commit', async () => {
  const { root } = repo();
  mkdirSync(join(root, f13Folder, 'mockups'), { recursive: true });
  writeFileSync(join(root, f13UxPath), f13ProseUx);
  const { rows, port } = f13Port();
  const first = await approve({ root, path: f13UxPath, ref: f13Ref, roles: ['dev'], env, events: port, now: () => 1000 });
  const again = await approve({ root, path: f13UxPath, ref: f13Ref, roles: ['dev'], env, events: port, now: () => 2000 });
  assert.equal(again.commit, first.commit);
  assert.equal(again.ux_approval, undefined);
  assert.deepEqual(rows, []);
});

test('F13 S4 an event-free ux.md is prose even when renderables exist', async () => {
  const { root } = repo();
  mkdirSync(join(root, f13Folder, 'mockups'), { recursive: true });
  writeFileSync(join(root, f13Folder, 'mockups', 'screen.html'), '<h1>screen</h1>');
  writeFileSync(join(root, f13UxPath), f13RenderedUx);
  const { rows, port } = f13Port();
  const result = await approve({ root, path: f13UxPath, ref: f13Ref, roles: ['dev'], env, events: port, now: () => 1000 });
  assert.equal(result.ux_approval, undefined);
  assert.deepEqual(rows, []);
});

test('F13 S4 rendered approval with gate_start still records the exact digest and file set', async () => {
  const { root } = repo();
  mkdirSync(join(root, f13Folder, 'mockups'), { recursive: true });
  writeFileSync(join(root, f13Folder, 'mockups', 'screen.html'), '<h1>screen</h1>');
  writeFileSync(join(root, f13UxPath), f13RenderedUx);
  const gateStart: GateEvent = { key: f13Ref.key, stage: 'ux', path: f13UxPath, version: 1, type: 'gate_start',
    unique_key: 'gate_start', at: 1, data: {} };
  const { rows, port } = f13Port([gateStart]);
  const expected = hashRenderables(join(root, f13Folder, 'mockups'));
  const result = await approve({ root, path: f13UxPath, ref: f13Ref, roles: ['dev'], env, events: port, now: () => 1000 });
  assert.deepEqual(result.ux_approval, { digest: expected.digest, files: expected.files.length });
  assert.deepEqual(rows.find((row) => row.type === 'ux_approval')?.data, expected);
});

test('F13 S6 approval with a throwing reader returns store_unavailable without mutation', async () => {
  const { root } = repo();
  mkdirSync(join(root, f13Folder, 'mockups'), { recursive: true });
  writeFileSync(join(root, f13UxPath), f13ProseUx);
  const before = readFileSync(join(root, f13UxPath), 'utf8');
  const head = git(root, 'rev-parse', 'HEAD');
  const events = { forGate: () => { throw new Error('store offline'); }, appendOnce: () => { throw new Error('must not append'); } };
  const result = await approve({ root, path: f13UxPath, ref: f13Ref, roles: ['dev'], env, events, now: () => 1000 });
  assert.deepEqual(result, { error: 'store_unavailable', stage: 'ux' });
  assert.equal(readFileSync(join(root, f13UxPath), 'utf8'), before);
  assert.equal(git(root, 'rev-parse', 'HEAD'), head);
});

test('F13 S6 approval returns store_unavailable if UX start loses the store after classification', async () => {
  const { root } = repo();
  const mockups = join(root, f13Folder, 'mockups');
  mkdirSync(mockups, { recursive: true });
  writeFileSync(join(mockups, 'screen.html'), '<h1>screen</h1>');
  writeFileSync(join(root, f13UxPath), f13RenderedUx);
  const head = git(root, 'rev-parse', 'HEAD');
  const rows: GateEvent[] = [{ key: f13Ref.key, stage: 'ux', path: f13UxPath, version: 1,
    type: 'gate_start', unique_key: 'gate_start', at: 1, data: {} }];
  let reads = 0;
  let appends = 0;
  const events = {
    forGate: () => { if (++reads === 2) throw new Error('store offline during start'); return [...rows]; },
    appendOnce: (_event: GateEvent) => { appends++; throw new Error('must not append'); },
  };

  const result = await approve({ root, path: f13UxPath, ref: f13Ref, roles: ['dev'], env, events });

  assert.deepEqual(result, { error: 'store_unavailable', stage: 'ux' });
  assert.equal(reads, 2);
  assert.equal(appends, 0);
  assert.equal(readFileSync(join(root, f13UxPath), 'utf8'), f13RenderedUx);
  assert.equal(git(root, 'rev-parse', 'HEAD'), head);
  assert.equal(rows.length, 1);
});

test('F13 unsafe mockups root blocks UX approval before any mutation', async () => {
  const { root } = repo();
  mkdirSync(join(root, f13Folder), { recursive: true });
  mkdirSync(join(root, 'outside'));
  symlinkSync(join(root, 'outside'), join(root, f13Folder, 'mockups'));
  writeFileSync(join(root, f13UxPath), f13ProseUx);
  const before = readFileSync(join(root, f13UxPath), 'utf8');
  const head = git(root, 'rev-parse', 'HEAD');
  const { rows, port } = f13Port();

  const result = await approve({ root, path: f13UxPath, ref: f13Ref, roles: ['dev'], env, events: port, now: () => 1000 });

  assert.equal(result.error, 'ux_mockups_unavailable');
  assert.equal(result.stage, 'ux');
  assert.match(result.reason, /mockups/);
  assert.equal(readFileSync(join(root, f13UxPath), 'utf8'), before);
  assert.equal(git(root, 'rev-parse', 'HEAD'), head);
  assert.deepEqual(rows, []);
});

test('F13 S7 approval commits for UX and another stage keep their SHAs', async () => {
  const { root } = repo();
  mkdirSync(join(root, f13Folder, 'mockups'), { recursive: true });
  writeFileSync(join(root, f13UxPath), f13ProseUx);
  const { rows, port } = f13Port();
  const ux = await approve({ root, path: f13UxPath, ref: f13Ref, roles: ['dev'], env, events: port, now: () => 1000 });
  const uxSha = approvalCommit(root, f13UxPath, 'ux', f13Ref.key, env);
  const architecture = readFileSync(new URL('../fixtures/feature/architecture.md', import.meta.url), 'utf8');
  writeFileSync(join(root, f13ArchPath), architecture);
  const arch = await approve({ root, path: f13ArchPath, ref: f13Ref, roles: ['dev'], env });
  const archSha = approvalCommit(root, f13ArchPath, 'architecture', f13Ref.key, env);
  deriveStage(root, f13Ref, 'HEAD', env, { forGate: () => rows });
  const again = await approve({ root, path: f13UxPath, ref: f13Ref, roles: ['dev'], env, events: port, now: () => 2000 });
  assert.ok(uxSha);
  assert.ok(archSha);
  assert.ok(arch.commit);
  assert.equal(again.commit, ux.commit);
  assert.equal(approvalCommit(root, f13UxPath, 'ux', f13Ref.key, env), uxSha);
  assert.equal(approvalCommit(root, f13ArchPath, 'architecture', f13Ref.key, env), archSha);
});

test("F5 S2-S12 recordGateWait derives hash-scoped cohorts in precedence order and is retry-safe", async () => {
  const p = gateRepo();
  try {
    const mod = await import("../../src/feature/gate-wait.ts").catch((error: unknown) => {
      assert.fail(`recordGateWait module must be loadable (${error instanceof Error ? error.message : String(error)})`);
    });
    assert.equal(typeof mod.recordGateWait, "function", "gate-wait.ts must export recordGateWait");
    const hash = "b".repeat(64);
    const events = p.store.gateEvents;
    const append = (type: string, unique_key: string, data: Record<string, unknown>, at: number) => events.appendOnce({
      key: gateKey, stage: "plan", path: gatePath, version: 1, type, unique_key, at, data,
    });
    append("gate_start", `gate-start-${hash}`, { revision_hash: hash }, 100);
    append("round", "round-b", { revision_hash: hash, outcome: "approve" }, 110);
    const write = () => mod.recordGateWait({ root: p.root, env: p.env, ref: p.ref, stage: "plan", path: gatePath,
      events, hash, commit: "HEAD", now: () => 200 });
    await write();
    const row = events.forGate(gateKey, "plan", gatePath).find((event) => event.type === "gate_wait");
    assert.equal(row?.data.cohort, "critic-approved");
    assert.equal(row?.data.ready_at, new Date(100).toISOString());
    await write();
    assert.equal(events.forGate(gateKey, "plan", gatePath).filter((event) => event.type === "gate_wait").length, 1);
  } finally { p.store.close(); }
});

test("F5 S2 approval records critic wait from gate_start to controlled committer time", async () => {
  const p = gateRepo();
  try {
    const { revisionHash } = await import("../../src/feature/gate-doc.ts");
    const hash = revisionHash(readFileSync(join(p.root, p.path), "utf8"), p.path);
    p.env.GIT_COMMITTER_DATE = "2031-04-05T06:07:08Z";
    p.env.GIT_AUTHOR_DATE = p.env.GIT_COMMITTER_DATE;
    p.store.gateEvents.appendOnce({ key: gateKey, stage: "plan", path: gatePath, version: 1,
      type: "gate_start", unique_key: `gate-start-${hash}`, at: Date.parse("2031-04-05T06:00:00Z"), data: { revision_hash: hash } });
    p.store.gateEvents.appendOnce({ key: gateKey, stage: "plan", path: gatePath, version: 1,
      type: "round", unique_key: "round-1", at: Date.parse("2031-04-05T06:01:00Z"),
      data: { round_number: 1, revision_hash: hash, outcome: "approve", findings: [], strongest_objection: "Rollback risk",
        same_runtime: false, critic_run_id: "critic-1", attempt_run_ids: ["critic-1"] } });
    const result = await approve({ root: p.root, path: p.path, ref: p.ref, roles: ["dev"], env: p.env,
      autoApprove: ["plan"], gateEvents: p.store.gateEvents, gateWaitEvents: p.store.gateEvents, now: () => Date.parse("2031-04-05T06:02:00Z") } as never);
    const row = p.store.gateEvents.forGate(gateKey, "plan", gatePath).find((event) => event.type === "gate_wait");
    assert.ok(result.commit);
    assert.equal(row?.data.revision_hash, hash);
    assertWait(row, { cohort: "critic-approved", readyAt: Date.parse("2031-04-05T06:00:00Z"), readySource: "gate_start" });
  } finally { p.store.close(); }
});

const F5_APPROVAL_AT = Date.parse("2031-04-05T06:07:08.000Z");
const F5_READY_AT = Date.parse("2031-04-05T06:00:00.000Z");

function f5Event(p: ReturnType<typeof gateRepo>, type: string, unique_key: string, data: Record<string, unknown>, at = F5_READY_AT) {
  p.store.gateEvents.appendOnce({ key: gateKey, stage: "plan", path: gatePath, version: 1, type, unique_key, at, data });
}

async function f5ApproveWith(setup: (p: ReturnType<typeof gateRepo>, hash: string) => void) {
  const p = gateRepo(false);
  const { revisionHash } = await import("../../src/feature/gate-doc.ts");
  const hash = revisionHash(readFileSync(join(p.root, p.path), "utf8"), p.path);
  p.env.GIT_COMMITTER_DATE = new Date(F5_APPROVAL_AT).toISOString();
  p.env.GIT_AUTHOR_DATE = new Date(F5_APPROVAL_AT - 3_600_000).toISOString();
  setup(p, hash);
  const result = await approve({ root: p.root, path: p.path, ref: p.ref, roles: ["dev"], env: p.env,
    autoApprove: [], gateEvents: p.store.gateEvents, gateWaitEvents: p.store.gateEvents,
    now: () => F5_APPROVAL_AT + 9000 } as never);
  const rows = p.store.gateEvents.forGate(gateKey, "plan", gatePath).filter((event) => event.type === "gate_wait");
  return { p, hash, result, rows };
}

function assertWait(row: { data: Record<string, unknown> } | undefined, expected: {
  cohort: string; readyAt: number; readySource: string; approvalAt?: number;
}) {
  assert.ok(row, "approval must append gate_wait");
  const approvalAt = expected.approvalAt ?? F5_APPROVAL_AT;
  assert.equal(row.data.cohort, expected.cohort);
  assert.equal(row.data.ready_at, new Date(expected.readyAt).toISOString());
  assert.equal(row.data.ready_source, expected.readySource);
  assert.equal(row.data.approval_at, new Date(approvalAt).toISOString());
  assert.equal(row.data.wait_ms, approvalAt - expected.readyAt);
}

test("F5 S2 precedence selects human-path when this hash has both an approving round and human verdict", async () => {
  const { p, hash, rows } = await f5ApproveWith((world, revision) => {
    f5Event(world, "gate_start", `gate-start-${revision}`, { revision_hash: revision });
    f5Event(world, "round", "round-current", { revision_hash: revision, outcome: "approve" }, F5_READY_AT + 1000);
    f5Event(world, "human_verdict", "human-current", { revision_hash: revision, verdict: "approve", source: "human_path" }, F5_READY_AT + 2000);
  });
  try { assert.equal(rows.length, 1); assertWait(rows[0], { cohort: "human-path", readyAt: F5_READY_AT, readySource: "gate_start" }); }
  finally { p.store.close(); }
});

test("F5 S2 escalation in the open episode takes precedence over a pre-opt-in verdict", async () => {
  const readyAt = Date.parse("2031-04-05T06:02:00.000Z");
  const { p, hash, rows } = await f5ApproveWith((world, revision) => {
    f5Event(world, "gate_start", `gate-start-${revision}`, { revision_hash: revision });
    f5Event(world, "escalation", "escalation", { revision_hash: revision }, F5_READY_AT + 1000);
    f5Event(world, "human_verdict", "pre-opt-in-current", { revision_hash: revision, verdict: "approve", source: "pre-opt-in ask",
      path_reason: "pre-opt-in ask", ready_at: new Date(readyAt).toISOString() }, F5_READY_AT + 2000);
  });
  try { assert.equal(rows.length, 1); assertWait(rows[0], { cohort: "escalated", readyAt: F5_READY_AT, readySource: "gate_start" }); }
  finally { p.store.close(); }
});

test("F5 S2 plain pre-opt-in verdict is human-path and its persisted ready_at supplies ready_commit", async () => {
  const readyAt = Date.parse("2031-04-05T06:02:00.000Z");
  const { p, hash, rows } = await f5ApproveWith((world, revision) => {
    f5Event(world, "human_verdict", "pre-opt-in-no-start", { revision_hash: revision, verdict: "approve", source: "pre-opt-in ask",
      path_reason: "pre-opt-in ask", ready_at: new Date(readyAt).toISOString() });
  });
  try { assert.equal(rows.length, 1); assertWait(rows[0], { cohort: "human-path", readyAt, readySource: "ready_commit" }); }
  finally { p.store.close(); }
});

test("F5 S4 pre-opt-in uses gate_start when F12 persisted that winning instant", async () => {
  const { p, rows } = await f5ApproveWith((world, revision) => {
    f5Event(world, "gate_start", `gate-start-${revision}`, { revision_hash: revision }, F5_READY_AT);
    f5Event(world, "human_verdict", "pre-opt-in-later", { revision_hash: revision, verdict: "approve", source: "pre-opt-in ask",
      path_reason: "pre-opt-in ask", ready_at: new Date(F5_READY_AT).toISOString() }, F5_READY_AT + 1000);
  });
  try { assert.equal(rows.length, 1); assertWait(rows[0], { cohort: "human-path", readyAt: F5_READY_AT, readySource: "gate_start" }); }
  finally { p.store.close(); }
});

test("F5 S4 ready_source is gate_start when ready_at matches any revision start", async () => {
  const earlierStart = F5_READY_AT - 60_000;
  const { p, rows } = await f5ApproveWith((world, revision) => {
    f5Event(world, "gate_start", "gate-start-earlier-revision", { revision_hash: "older-hash" }, earlierStart);
    f5Event(world, "gate_start", `gate-start-${revision}`, { revision_hash: revision }, F5_READY_AT);
    f5Event(world, "human_verdict", "pre-opt-in-earlier-ready", { revision_hash: revision, verdict: "approve",
      source: "pre-opt-in ask", path_reason: "pre-opt-in ask", ready_at: new Date(earlierStart).toISOString() }, F5_READY_AT + 1000);
  });
  try { assert.equal(rows.length, 1); assertWait(rows[0], { cohort: "human-path", readyAt: earlierStart, readySource: "gate_start" }); }
  finally { p.store.close(); }
});

test("F5 S2 plain approving human verdict and gate_start produce human-path", async () => {
  const { p, hash, rows } = await f5ApproveWith((world, revision) => {
    f5Event(world, "gate_start", `gate-start-${revision}`, { revision_hash: revision });
    f5Event(world, "human_verdict", "human-approve", { revision_hash: revision, verdict: "approved", source: "escalated" }, F5_READY_AT + 1000);
  });
  try { assert.equal(rows.length, 1); assertWait(rows[0], { cohort: "human-path", readyAt: F5_READY_AT, readySource: "gate_start" }); }
  finally { p.store.close(); }
});

test("F5 S11 same-hash gate_start without rounds or human verdict records unlisted human-path", async () => {
  const { p, rows } = await f5ApproveWith((world, revision) => {
    f5Event(world, "gate_start", `gate-start-${revision}`, { revision_hash: revision });
  });
  try { assert.equal(rows.length, 1); assertWait(rows[0], { cohort: "human-path", readyAt: F5_READY_AT, readySource: "gate_start" }); }
  finally { p.store.close(); }
});

test("F5 S5 no matching evidence writes no gate_wait while approval still returns its commit", async () => {
  const { p, result, rows } = await f5ApproveWith(() => {});
  try { assert.ok(result.commit); assert.deepEqual(rows, []); }
  finally { p.store.close(); }
});

test("F5 S3 escalated revised approval uses the revised hash's own gate_start", async () => {
  const hashA = "a".repeat(64);
  const { p, hash, rows } = await f5ApproveWith((world, revision) => {
    f5Event(world, "gate_start", `gate-start-${hashA}`, { revision_hash: hashA }, F5_READY_AT - 60000);
    f5Event(world, "escalation", "escalation", { revision_hash: hashA }, F5_READY_AT - 59000);
    f5Event(world, "human_verdict", "changes-a", { revision_hash: hashA, verdict: "changes-requested" }, F5_READY_AT - 58000);
    f5Event(world, "gate_start", `gate-start-${revision}`, { revision_hash: revision }, F5_READY_AT);
    f5Event(world, "human_verdict", "approve-b", { revision_hash: revision, verdict: "approve", source: "escalated" }, F5_READY_AT + 1000);
  });
  try { assert.equal(rows[0]?.data.revision_hash, hash); assertWait(rows[0], { cohort: "escalated", readyAt: F5_READY_AT, readySource: "gate_start" }); }
  finally { p.store.close(); }
});

test("F5 S8 approval of hash A closes its episode before clean critic approval of revised hash B", async () => {
  const p = gateRepo(false);
  try {
    const { revisionHash } = await import("../../src/feature/gate-doc.ts");
    const hashA = revisionHash(readFileSync(join(p.root, p.path), "utf8"), p.path);
    p.env.GIT_COMMITTER_DATE = new Date(F5_APPROVAL_AT - 60000).toISOString();
    p.env.GIT_AUTHOR_DATE = p.env.GIT_COMMITTER_DATE;
    f5Event(p, "gate_start", `gate-start-${hashA}`, { revision_hash: hashA }, F5_READY_AT - 60000);
    f5Event(p, "escalation", "escalation", { revision_hash: hashA }, F5_READY_AT - 59000);
    f5Event(p, "human_verdict", "approve-a", { revision_hash: hashA, verdict: "approve", source: "escalated" }, F5_READY_AT - 58000);
    const approvalA = await approve({ root: p.root, path: p.path, ref: p.ref, roles: ["dev"], env: p.env, autoApprove: [],
      gateEvents: p.store.gateEvents, gateWaitEvents: p.store.gateEvents } as never);
    const firstRows = p.store.gateEvents.forGate(gateKey, "plan", gatePath).filter((event) => event.type === "gate_wait");
    assert.ok(approvalA.commit);
    assert.equal(firstRows.length, 1);
    assertWait(firstRows[0], { cohort: "escalated", readyAt: F5_READY_AT - 60000, readySource: "gate_start", approvalAt: F5_APPROVAL_AT - 60000 });
    writeFileSync(join(p.root, p.path), readFileSync(join(p.root, p.path), "utf8").replace("Keep the rollout safe.", "Keep the rollout revised."));
    const hashB = revisionHash(readFileSync(join(p.root, p.path), "utf8"), p.path);
    p.env.GIT_COMMITTER_DATE = new Date(F5_APPROVAL_AT).toISOString();
    p.env.GIT_AUTHOR_DATE = p.env.GIT_COMMITTER_DATE;
    f5Event(p, "gate_start", `gate-start-${hashB}`, { revision_hash: hashB }, F5_READY_AT);
    f5Event(p, "round", "round-b", { revision_hash: hashB, outcome: "approve" }, F5_READY_AT + 1000);
    const approvalB = await approve({ root: p.root, path: p.path, ref: p.ref, roles: ["dev"], env: p.env, autoApprove: [],
      gateEvents: p.store.gateEvents, gateWaitEvents: p.store.gateEvents } as never);
    const rows = p.store.gateEvents.forGate(gateKey, "plan", gatePath).filter((event) => event.type === "gate_wait");
    assert.ok(approvalB.commit);
    assert.equal(rows.length, 2);
    assert.equal(rows[0]?.data.revision_hash, hashA);
    assert.equal(rows[1]?.data.revision_hash, hashB);
    assertWait(rows[1], { cohort: "critic-approved", readyAt: F5_READY_AT, readySource: "gate_start" });
  } finally { p.store.close(); }
});

test("F5 S9 escalation remains open across changes-requested and human approval of revised hash B", async () => {
  const hashA = "a".repeat(64);
  const { p, hash, rows } = await f5ApproveWith((world, revision) => {
    f5Event(world, "gate_start", `gate-start-${hashA}`, { revision_hash: hashA }, F5_READY_AT - 60000);
    f5Event(world, "escalation", "escalation", { revision_hash: hashA }, F5_READY_AT - 59000);
    f5Event(world, "human_verdict", "changes-a", { revision_hash: hashA, verdict: "changes-requested" }, F5_READY_AT - 58000);
    f5Event(world, "gate_start", `gate-start-${revision}`, { revision_hash: revision });
    f5Event(world, "human_verdict", "approve-b", { revision_hash: revision, verdict: "approve" }, F5_READY_AT + 1000);
  });
  try { assert.equal(rows[0]?.data.revision_hash, hash); assertWait(rows[0], { cohort: "escalated", readyAt: F5_READY_AT, readySource: "gate_start" }); }
  finally { p.store.close(); }
});

test("F5 S10 prior approving round closes episode so B is human-path despite A's escalation", async () => {
  const p = gateRepo(false);
  try {
    const { revisionHash } = await import("../../src/feature/gate-doc.ts");
    const hashA = revisionHash(readFileSync(join(p.root, p.path), "utf8"), p.path);
    p.env.GIT_COMMITTER_DATE = new Date(F5_APPROVAL_AT - 60000).toISOString();
    p.env.GIT_AUTHOR_DATE = p.env.GIT_COMMITTER_DATE;
    f5Event(p, "gate_start", `gate-start-${hashA}`, { revision_hash: hashA }, F5_READY_AT - 60000);
    f5Event(p, "escalation", "escalation", { revision_hash: hashA }, F5_READY_AT - 59000);
    f5Event(p, "round", "approve-a", { revision_hash: hashA, outcome: "approve" }, F5_READY_AT - 58000);
    const failingEvents = { forGate: (...args: Parameters<typeof p.store.gateEvents.forGate>) => p.store.gateEvents.forGate(...args),
      appendOnce() { throw new Error("injected A gate_wait append failure"); } };
    const approvalA = await approve({ root: p.root, path: p.path, ref: p.ref, roles: ["dev"], env: p.env, autoApprove: [],
      gateEvents: failingEvents } as never);
    assert.equal(p.store.gateEvents.forGate(gateKey, "plan", gatePath).some((event) => event.unique_key === `gate-wait-${hashA}`), false);
    writeFileSync(join(p.root, p.path), readFileSync(join(p.root, p.path), "utf8").replace("Keep the rollout safe.", "Keep the rollout revised."));
    const hashB = revisionHash(readFileSync(join(p.root, p.path), "utf8"), p.path);
    p.env.GIT_COMMITTER_DATE = new Date(F5_APPROVAL_AT).toISOString();
    p.env.GIT_AUTHOR_DATE = p.env.GIT_COMMITTER_DATE;
    f5Event(p, "gate_start", `gate-start-${hashB}`, { revision_hash: hashB }, F5_READY_AT);
    f5Event(p, "human_verdict", "approve-b", { revision_hash: hashB, verdict: "approve" }, F5_READY_AT + 1000);
    const approvalB = await approve({ root: p.root, path: p.path, ref: p.ref, roles: ["dev"], env: p.env, autoApprove: [],
      gateEvents: p.store.gateEvents, gateWaitEvents: p.store.gateEvents } as never);
    assert.ok(approvalA.commit);
    assert.ok(approvalB.commit);
    const rows = p.store.gateEvents.forGate(gateKey, "plan", gatePath).filter((event) => event.type === "gate_wait");
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.data.revision_hash, hashB);
    assertWait(rows[0], { cohort: "human-path", readyAt: F5_READY_AT, readySource: "gate_start" });
  } finally { p.store.close(); }
});

test("F5 S7 unchanged reapproval is idempotent without another git show; revised approval appends a second row", async () => {
  const p = gateRepo(false);
  const shim = join(p.root, "bin/git");
  const countFile = join(p.root, "show-count");
  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  mkdirSync(join(p.root, "bin"), { recursive: true });
  writeFileSync(shim, `#!/bin/sh\ncase " $* " in *" show -s --format=%ct "*) echo show >> '${countFile}';; esac\nexec '${realGit}' "$@"\n`, { mode: 0o755 });
  try {
    const { revisionHash } = await import("../../src/feature/gate-doc.ts");
    const firstHash = revisionHash(readFileSync(join(p.root, p.path), "utf8"), p.path);
    p.env.PATH = `${join(p.root, "bin")}:${p.env.PATH ?? ""}`;
    p.env.GIT_COMMITTER_DATE = "2031-04-05T06:07:08Z";
    p.env.GIT_AUTHOR_DATE = p.env.GIT_COMMITTER_DATE;
    f5Event(p, "gate_start", `gate-start-${firstHash}`, { revision_hash: firstHash });
    const first = await approve({ root: p.root, path: p.path, ref: p.ref, roles: ["dev"], env: p.env, autoApprove: [],
      gateEvents: p.store.gateEvents, gateWaitEvents: p.store.gateEvents } as never);
    const firstRow = p.store.gateEvents.forGate(gateKey, "plan", gatePath).find((event) => event.type === "gate_wait");
    const showCount = () => existsSync(countFile) ? readFileSync(countFile, "utf8").trim().split("\n").filter(Boolean).length : 0;
    const countAfterFirst = showCount();
    const same = await approve({ root: p.root, path: p.path, ref: p.ref, roles: ["dev"], env: p.env, autoApprove: [],
      gateEvents: p.store.gateEvents, gateWaitEvents: p.store.gateEvents } as never);
    assert.deepEqual(same, first);
    assert.equal(showCount(), countAfterFirst, "same-hash retry must skip git show");
    writeFileSync(join(p.root, p.path), readFileSync(join(p.root, p.path), "utf8").replace("Keep the rollout safe.", "Keep the rollout reversible."));
    const nextHash = revisionHash(readFileSync(join(p.root, p.path), "utf8"), p.path);
    f5Event(p, "gate_start", `gate-start-${nextHash}`, { revision_hash: nextHash }, F5_READY_AT + 1000);
    const next = await approve({ root: p.root, path: p.path, ref: p.ref, roles: ["dev"], env: p.env, autoApprove: [],
      gateEvents: p.store.gateEvents, gateWaitEvents: p.store.gateEvents } as never);
    const rows = p.store.gateEvents.forGate(gateKey, "plan", gatePath).filter((event) => event.type === "gate_wait");
    assert.ok(next.commit);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows[0], firstRow);
    assert.equal(rows[1]?.data.revision_hash, nextHash);
    assert.equal(rows[1]?.data.ready_at, new Date(F5_READY_AT + 1000).toISOString());
  } finally { p.store.close(); }
});

test("F5 S12 append failure preserves approval result and later retry fills the omitted row", async () => {
  const p = gateRepo(false);
  try {
    const { revisionHash } = await import("../../src/feature/gate-doc.ts");
    const hash = revisionHash(readFileSync(join(p.root, p.path), "utf8"), p.path);
    f5Event(p, "gate_start", `gate-start-${hash}`, { revision_hash: hash });
    p.env.GIT_COMMITTER_DATE = "2031-04-05T06:07:08Z";
    p.env.GIT_AUTHOR_DATE = p.env.GIT_COMMITTER_DATE;
    const failingWriter = { forGate: (...args: Parameters<typeof p.store.gateEvents.forGate>) => p.store.gateEvents.forGate(...args),
      appendOnce() { throw new Error("injected gate_wait append failure"); } };
    const first = await approve({ root: p.root, path: p.path, ref: p.ref, roles: ["dev"], env: p.env, autoApprove: [],
      gateEvents: failingWriter } as never);
    assert.ok(first.commit);
    assert.deepEqual(Object.keys(first).sort(), ["commit", "key", "mirror", "type"].sort());
    assert.equal(p.store.gateEvents.forGate(gateKey, "plan", gatePath).some((event) => event.type === "gate_wait"), false);
    const retry = await approve({ root: p.root, path: p.path, ref: p.ref, roles: ["dev"], env: p.env, autoApprove: [],
      gateEvents: p.store.gateEvents, gateWaitEvents: p.store.gateEvents } as never);
    assert.deepEqual(retry, first);
    assertWait(p.store.gateEvents.forGate(gateKey, "plan", gatePath).find((event) => event.type === "gate_wait"),
      { cohort: "human-path", readyAt: Date.parse("2031-04-05T06:00:00Z"), readySource: "gate_start" });
  } finally { p.store.close(); }
});

test("F5 S12 git show failure preserves the approval result and retry records the wait", async () => {
  const p = gateRepo(false);
  const originalPath = p.env.PATH ?? "";
  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  mkdirSync(join(p.root, "bin"), { recursive: true });
  writeFileSync(join(p.root, "bin/git"), `#!/bin/sh\ncase " $* " in *" show -s --format=%ct "*) exit 1;; esac\nexec '${realGit}' "$@"\n`, { mode: 0o755 });
  try {
    const { revisionHash } = await import("../../src/feature/gate-doc.ts");
    const hash = revisionHash(readFileSync(join(p.root, p.path), "utf8"), p.path);
    f5Event(p, "gate_start", `gate-start-${hash}`, { revision_hash: hash });
    p.env.GIT_COMMITTER_DATE = "2031-04-05T06:07:08Z";
    p.env.GIT_AUTHOR_DATE = p.env.GIT_COMMITTER_DATE;
    p.env.PATH = `${join(p.root, "bin")}:${originalPath}`;
    const first = await approve({ root: p.root, path: p.path, ref: p.ref, roles: ["dev"], env: p.env, autoApprove: [],
      gateEvents: p.store.gateEvents, gateWaitEvents: p.store.gateEvents } as never);
    assert.ok(first.commit);
    assert.deepEqual(Object.keys(first).sort(), ["commit", "key", "mirror", "type"].sort());
    assert.equal(p.store.gateEvents.forGate(gateKey, "plan", gatePath).some((event) => event.type === "gate_wait"), false);
    p.env.PATH = originalPath;
    const retry = await approve({ root: p.root, path: p.path, ref: p.ref, roles: ["dev"], env: p.env, autoApprove: [],
      gateEvents: p.store.gateEvents, gateWaitEvents: p.store.gateEvents } as never);
    assert.deepEqual(retry, first);
    assertWait(p.store.gateEvents.forGate(gateKey, "plan", gatePath).find((event) => event.type === "gate_wait"),
      { cohort: "human-path", readyAt: F5_READY_AT, readySource: "gate_start" });
  } finally { p.store.close(); }
});
