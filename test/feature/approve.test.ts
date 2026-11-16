import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { approve } from "../../src/feature/approve.ts";
import { featureApprove } from "../../src/feature/surface.ts";
import { changedSinceApproval } from "../../src/feature/history.ts";
import { deriveStage } from "../../src/feature/stage.ts";
import type { FeatureRef } from "../../src/feature/ref.ts";
import { tempDir } from "../helpers/tmp.ts";
import { initRepo } from "../helpers/git.ts";
import { hashRenderables } from "../../src/ux/renderables.ts";
import type { GateEvent } from "../../src/feature/ux-gate.ts";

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

test("approval commits only the doc and preserves unrelated staged and unstaged work", async () => {
  const { root, path } = repo();
  writeFileSync(join(root, "staged.txt"), "staged\n");
  git(root, "add", "staged.txt");
  writeFileSync(join(root, "modified.txt"), "modified\n");
  await approve({ root, path: rel, ref, roles: ["dev"], env });
  assert.deepEqual(git(root, "show", "--pretty=format:", "--name-only").split("\n").filter(Boolean), [rel]);
  assert.equal(git(root, "diff", "--cached", "--name-only"), "staged.txt");
  assert.equal(git(root, "status", "--porcelain", "modified.txt"), "?? modified.txt");
  assert.match(readFileSync(path, "utf8"), /\*\*Status:\*\* Approved/);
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

test('featureApprove records UX approval with the shared store while a legacy adapter has no events', async () => {
  const { gateEventsFromStore } = await import('../../src/feature/ux-gate.ts');
  assert.equal(gateEventsFromStore({}), undefined);
  const { root } = repo();
  const path = '.maestro/docs/features/demo/F1-demo/ux.md';
  const mockups = join(root, '.maestro/docs/features/demo/F1-demo/mockups');
  mkdirSync(mockups, { recursive: true });
  writeFileSync(join(mockups, 'screen.html'), '<h1>screen</h1>');
  writeFileSync(join(root, path), '# UX\n**Status:** Draft\n\n## Flows\nReview.\n\n## Screens and states\n- Screen: `mockups/screen.html`\n\n## Accessibility\nKeyboard.\n');
  const result = await featureApprove(root, env, path, ['dev']);
  assert.equal(result.type, 'ux');
  assert.equal(result.ux_approval?.files, 1);
  const { openStore } = await import('../../src/store/sqlite.ts');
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
  const events = {
    forGate: () => [...rows],
    appendOnce: (event: GateEvent) => {
      rows.push(event);
      if (event.type === 'gate_start') writeFileSync(frame, 'after');
      return event;
    },
  };
  const featureRef: FeatureRef = { ...ref, kind: 'feature', folder: '.maestro/docs/features/demo/F1-demo', key: 'demo/F1-demo', id: 'F1' };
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
