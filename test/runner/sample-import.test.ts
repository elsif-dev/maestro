import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { importAttemptSamples } from "../../src/runner/sample-import.ts";
import type { Attempt, Run, Store } from "../../src/store/store.ts";
import { makeProject } from "../helpers/project.ts";

type Fixture = { store: Store; run: Run; attempt: Attempt; logPath: string; prefixPath: string; samplePath: (index: number) => string; dbPath: string };

function fixture(): Fixture {
  const p = makeProject();
  const ctx = p.ctx();
  const run: Run = { id: "f3-import", role: "ts-writer", requested_tier: "sonnet", label: "", tags: {}, brief_path: "b",
    checkout: p.root, cwd: p.root, timeout_s: 60, created_at: 1, status: "running" };
  const logPath = join(p.runsDir, "f3-import.1.jsonl");
  const attempt: Attempt = { run_id: run.id, n: 1, tier: "sonnet", runtime: "codex", model: "m", argv: [], env: {}, mux: "none", log_path: logPath };
  ctx.store.insertRun(run);
  ctx.store.insertAttempt(attempt);
  const stem = logPath.replace(/\.jsonl$/, "");
  mkdirSync(p.runsDir, { recursive: true });
  return { store: ctx.store, run: ctx.store.getRun(run.id)!, attempt: ctx.store.getAttempt(run.id, 1)!, logPath,
    prefixPath: `${stem}.prefix.json`, samplePath: (index) => `${stem}.sample.${index}.json`, dbPath: join(ctx.cfg.dir, "maestro.db") };
}

function artifact(f: Fixture, changes: Record<string, unknown> = {}): Record<string, unknown> {
  return { version: 1, run_id: f.run.id, attempt_n: f.attempt.n, checkout: f.run.checkout, kind: "test", command: "npm run test:quiet",
    command_index: 0, started_at: 100, ended_at: 125, wall_ms: 25, cpu_ms: 12, cpu_ratio: 0.48, peak_rss_bytes: 4096,
    exit_code: 0, exit_signal: null, method: "linux-proc", complete: true, ...changes };
}

function writePrefix(f: Fixture, entries: { kind: string; command: string }[] = [{ kind: "test", command: "npm run test:quiet" }]): void {
  writeFileSync(f.prefixPath, JSON.stringify(entries));
}

function rowCount(f: Fixture): number {
  const db = new DatabaseSync(f.dbPath);
  try { return Number((db.prepare("SELECT count(*) AS n FROM command_samples").get() as { n: number }).n); }
  finally { db.close(); }
}

function importSamples(f: Fixture): void { importAttemptSamples(f.store, f.run, f.attempt); }

test("F3 S4 incomplete artifact ignored", () => {
  const f = fixture();
  writePrefix(f);
  writeFileSync(f.samplePath(0), JSON.stringify(artifact(f, { complete: false })));
  importSamples(f);
  assert.equal(rowCount(f), 0);
});

test("F3 S4 failed command imports", () => {
  const f = fixture();
  writePrefix(f);
  writeFileSync(f.samplePath(0), JSON.stringify(artifact(f, { exit_code: 7, cpu_ms: 19, cpu_ratio: 0.76, peak_rss_bytes: 8192 })));
  importSamples(f);
  const [row] = f.store.commandSamples.recent(f.run.checkout, "test", "npm run test:quiet");
  assert.deepEqual([row?.exitCode, row?.cpuMs, row?.peakRssBytes], [7, 19, 8192]);
});

test("sample importer rejects symlinks for sample and prefix artifacts", () => {
  const sampleLink = fixture();
  writePrefix(sampleLink);
  const outsideSample = join(sampleLink.run.checkout, "outside.sample.json");
  writeFileSync(outsideSample, JSON.stringify(artifact(sampleLink)));
  symlinkSync(outsideSample, sampleLink.samplePath(0));
  importSamples(sampleLink);
  assert.equal(rowCount(sampleLink), 0);

  const prefixLink = fixture();
  const outsidePrefix = join(prefixLink.run.checkout, "outside.prefix.json");
  writeFileSync(outsidePrefix, JSON.stringify([{ kind: "test", command: "npm run test:quiet" }]));
  symlinkSync(outsidePrefix, prefixLink.prefixPath);
  writeFileSync(prefixLink.samplePath(0), JSON.stringify(artifact(prefixLink)));
  importSamples(prefixLink);
  assert.equal(rowCount(prefixLink), 0);
});

test("F3 S9 retry and reject", () => {
  const f = fixture();
  writePrefix(f);
  const valid = f.samplePath(0);
  writeFileSync(valid, JSON.stringify(artifact(f)));
  importSamples(f);
  const before = f.store.commandSamples.recent(f.run.checkout, "test", "npm run test:quiet")[0]!;
  importSamples(f);
  assert.equal(rowCount(f), 1);
  assert.deepEqual(f.store.commandSamples.recent(f.run.checkout, "test", "npm run test:quiet")[0], before);

  const rejects = [
    { label: "malformed JSON", content: "{", manifest: [{ kind: "test", command: "npm run test:quiet" }], index: 0 },
    { label: "run mismatch", content: (x: Fixture) => artifact(x, { run_id: "other-run" }), manifest: [{ kind: "test", command: "npm run test:quiet" }], index: 0 },
    { label: "attempt mismatch", content: (x: Fixture) => artifact(x, { attempt_n: 2 }), manifest: [{ kind: "test", command: "npm run test:quiet" }], index: 0 },
    { label: "checkout mismatch", content: (x: Fixture) => artifact(x, { checkout: "/another/checkout" }), manifest: [{ kind: "test", command: "npm run test:quiet" }], index: 0 },
    { label: "index mismatch", content: (x: Fixture) => artifact(x, { command_index: 1 }), manifest: [{ kind: "test", command: "npm run test:quiet" }], index: 1 },
    { label: "kind mismatch", content: (x: Fixture) => artifact(x, { kind: "prepare" }), manifest: [{ kind: "test", command: "npm run test:quiet" }], index: 0 },
    { label: "command mismatch", content: (x: Fixture) => artifact(x, { command: "another command" }), manifest: [{ kind: "test", command: "npm run test:quiet" }], index: 0 },
    { label: "command matches another same-kind entry", content: (x: Fixture) => artifact(x, { command_index: 1, command: "first command" }), manifest: [{ kind: "test", command: "first command" }, { kind: "test", command: "second command" }], index: 1 },
    { label: "incomplete artifact", content: (x: Fixture) => artifact(x, { complete: false }), manifest: [{ kind: "test", command: "npm run test:quiet" }], index: 0 },
  ];
  for (const item of rejects) {
    const bad = fixture();
    writePrefix(bad, item.manifest);
    const content = typeof item.content === "string" ? item.content : JSON.stringify(item.content(bad));
    writeFileSync(bad.samplePath(item.index), content);
    importSamples(bad);
    assert.equal(rowCount(bad), 0, `${item.label} artifact was imported`);
  }

  const outsideFixture = fixture();
  writePrefix(outsideFixture);
  writeFileSync(join(outsideFixture.run.checkout, "outside.sample.0.json"), JSON.stringify(artifact(outsideFixture)));
  importSamples(outsideFixture);
  assert.equal(rowCount(outsideFixture), 0, "artifact outside attempt runs dir was imported");
});

test("F8 S6 cohort import trusts the run row over artifact claims", () => {
  for (const cohort of ["baseline", "brokered"] as const) {
    const f = fixture();
    (f.run as Run & { cohort: string }).cohort = cohort;
    writePrefix(f);
    writeFileSync(f.samplePath(0), JSON.stringify(artifact(f, { cohort: cohort === "baseline" ? "brokered" : undefined })));
    importSamples(f);
    const db = new DatabaseSync(f.dbPath);
    try {
      const row = db.prepare("SELECT cohort FROM command_samples WHERE run_id = ?").get(f.run.id) as { cohort?: string } | undefined;
      assert.equal(row?.cohort, cohort);
    } finally { db.close(); }
  }
});
