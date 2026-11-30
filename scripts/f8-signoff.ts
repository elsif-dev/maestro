#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config/load.ts";
import { dispatch } from "../src/dispatch/launch.ts";
import { status } from "../src/dispatch/status.ts";
import { wait } from "../src/dispatch/wait.ts";
import { failureReading } from "../src/dispatch/load-finalize.ts";
import { adopt, admit } from "../src/lease/db.ts";
import { openStore } from "../src/store/sqlite.ts";
import type { CommandSampleKind, Run } from "../src/store/store.ts";
import type { Multiplexer } from "../src/mux/mux.ts";
import { fixture, upProbe } from "../test/helpers/project.ts";

const CASES = ["baseline-fill", "brokered-queue-contrast", "expired-baseline", "mixed-prefix", "null-identity", "load-below", "load-equal", "load-above", "load-empty", "load-invalid", "load-late", "timeout", "never-started", "host-failed", "stopped", "done"] as const;
type CaseName = typeof CASES[number];
// The fixture root is MAESTRO_HOME's parent: `<root>/home` is the lease home and `<root>/checkout`
// the throwaway checkout. Sign-off uses MAESTRO_HOME=/tmp/maestro-f8-qa/home; each test run passes
// its own temp root, so concurrent suites never share (or delete) each other's fixture (#375).
const EXAMPLE_HOME = "/tmp/maestro-f8-qa/home";
let checkout = "";
let fixedHome = "";
const source = realpathSync(join(dirname(fileURLToPath(import.meta.url)), ".."));
const inside = (a: string, b: string) => a === b || a.startsWith(b + sep);

/** The real path of `path`, or of its nearest existing ancestor plus the rest, so a symlink above a
 * directory that does not exist yet cannot hide where `mkdirSync` would create it. */
function canonical(path: string): string {
  const full = resolve(path);
  if (existsSync(full)) return realpathSync(full);
  const parent = dirname(full);
  return parent === full ? full : join(canonical(parent), basename(full));
}

function leaseSummary(runId: string) {
  const dbPath = join(fixedHome, ".maestro", "leases.db");
  if (!existsSync(dbPath)) return { leases_db_exists: false, rows_for_run: [] };
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db.prepare("SELECT state, proof FROM lease WHERE kind = 'prefix' AND run_id = ? ORDER BY attempt_n").all(runId) as Array<{
      state: string; proof: string | null;
    }>;
    return { leases_db_exists: true, rows_for_run: rows.map(row => ({
      state: row.state,
      proof_present: typeof row.proof === "string" && row.proof.length > 0,
    })) };
  } finally { db.close(); }
}

function safeHome(): string {
  const value = process.env.MAESTRO_HOME;
  if (!value) throw new Error("MAESTRO_HOME must be set to a temporary directory outside ~/.maestro and the source checkout");
  const actual = canonical(value);
  const homeRoot = realpathSync(homedir());
  const maestroPath = join(homeRoot, ".maestro");
  const realMaestro = existsSync(maestroPath) ? realpathSync(maestroPath) : maestroPath;
  const roots = [realMaestro, source];
  if (roots.some(root => inside(actual, root) || inside(root, actual))) {
    throw new Error(`Refusing unsafe MAESTRO_HOME: ${actual} overlaps ${realMaestro} or the source checkout`);
  }
  // The harness creates and git-inits a sibling checkout, so the root must be disposable.
  const temps = [...new Set(["/tmp", tmpdir()].map(canonical))];
  const root = dirname(actual);
  if (basename(actual) !== "home" || !temps.some(temp => root !== temp && inside(root, temp))) {
    throw new Error(`Refusing unsafe MAESTRO_HOME: ${actual} must be <root>/home with <root> inside ${temps.join(" or ")}`);
  }
  mkdirSync(actual, { recursive: true });
  return realpathSync(actual);
}

function configFor(name: CaseName): string {
  const prepare = name === "mixed-prefix" ? "    prepare: [\"npm run prepare\"]\n" : "";
  return `version: 1\nmultiplexer: none\ndefault_timeout_min: 5\ntiers:\n  - name: signoff\n    runtime: codex\n    models: [gpt-6-luna]\n    context: 200000\n    price: {input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125}\nworkflow:\n  setup_command: npm run setup\n  test_command: npm run test:quiet\nroles:\n  signoff:\n    description: Local F8 sign-off fixture\n    access: write\n    default_tier: signoff\n${prepare}    prompt: Inspect the sign-off fixture.\n  merge-queue:\n    default_tier: signoff\n    models: [signoff]\n`;
}

function seedSamples(store: ReturnType<typeof openStore>, at: number, counts: { baseline: number; brokered: number }, kind: CommandSampleKind, command: string, identity: string): void {
  for (const cohort of ["baseline", "brokered"] as const) for (let i = 0; i < counts[cohort]; i++) {
    const runId = `f8-${identity}-${cohort}-${i}`;
    if (store.commandSamples.recent(checkout, kind, command, 100).some(row => row.runId === runId)) continue;
    const endedAt = at - (counts[cohort] - i) * 1000;
    store.commandSamples.append({ checkout, kind, command, runId, attemptN: 1, commandIndex: 0,
      startedAt: endedAt - 1000, endedAt, wallMs: 1000, cpuMs: 500, cpuRatio: 0.5, peakRssBytes: 1024,
      exitCode: 0, exitSignal: null, method: "linux-proc", cohort });
  }
}

async function main(): Promise<void> {
  const name = process.argv[2] as CaseName | undefined;
  if (!name || !CASES.includes(name) || process.argv.length !== 3) throw new Error(`Usage: MAESTRO_HOME=${EXAMPLE_HOME} node scripts/f8-signoff.ts <${CASES.join("|")}>\nReset: remove only MAESTRO_HOME's parent directory.`);
  fixedHome = safeHome();
  checkout = join(dirname(fixedHome), "checkout");
  mkdirSync(join(fixedHome, ".maestro"), { recursive: true, mode: 0o700 });
  const leasePath = join(fixedHome, ".maestro", "leases.db");
  for (const suffix of ["", "-wal", "-shm"]) rmSync(leasePath + suffix, { force: true });
  mkdirSync(join(checkout, ".maestro", "runs"), { recursive: true });
  if (!existsSync(join(checkout, ".git"))) execFileSync("git", ["init", "-q", checkout]);
  writeFileSync(join(checkout, ".maestro", "config.yml"), configFor(name));
  writeFileSync(join(checkout, "package.json"), "{\"name\":\"f8-signoff-fixture\",\"private\":true}\n");

  const dbPath = join(checkout, ".maestro", `f8-${name}.db`);
  for (const suffix of ["", "-wal", "-shm"]) rmSync(dbPath + suffix, { force: true });
  const store = openStore(dbPath);
  let now = Date.now();
  const clock = { now: () => now, advance: (ms: number) => { now += ms; } };
  const env: Record<string, string> = { HOME: fixedHome, MAESTRO_HOME: fixedHome, MAESTRO_LEASE_CAPACITY: "1", PATH: process.env.PATH ?? "/usr/bin:/bin" };
  let probedLoad = 0;
  const hostProbe = { load1: () => probedLoad, freeMemBytes: () => 8 * 1024 ** 3, cores: () => 2 };
  const fakeWorkerPid = process.pid + 100_000;
  const mux: Multiplexer = {
    name: "none", capabilities: new Set(),
    async host(options) {
      if (name === "host-failed") throw new Error("fake sign-off host failure");
      if (name === "null-identity") {
        const leaseId = Number(options.env.MAESTRO_LEASE_ID);
        const proof = options.env.MAESTRO_LEASE_PROOF;
        if (!Number.isSafeInteger(leaseId) || !proof) throw new Error("fake worker received no lease proof");
        const adopted = adopt(join(fixedHome, ".maestro", "leases.db"), ctx.leaseDeps, leaseId, proof, fakeWorkerPid);
        if (!adopted.updated) throw new Error("fake worker could not adopt its lease");
      }
      return { fake: "f8-signoff" };
    },
    async alive() { return name !== "never-started"; }, async close() { return "gone"; }, async label() {},
  };
  const cfg = loadConfig(checkout, env);
  const ctx = {
    cfg, store, mux, probe: upProbe, now: clock.now, env, self: [process.execPath, "never-started-runner.ts"], hostProbe,
    leaseDeps: { env, homedir: () => fixedHome, now: clock.now, procStart: (pid: number) => pid === process.pid ? "f8-signoff" : pid === fakeWorkerPid ? "f8-signoff-worker" : null,
      bootId: () => "f8-signoff", readMounts: () => "rootfs / ext4 rw 0 0\n", hostProbe },
    spawnWaiter: async () => ({ pid: process.pid }), sleep: async (ms: number) => { clock.advance(ms); }, budgetRefresh: { kick() {}, settled: async () => {} },
  } as any;
  try {
    const commands = name === "mixed-prefix"
      ? [{ kind: "setup" as const, command: "npm run setup" }, { kind: "prepare" as const, command: "npm run prepare" }, { kind: "test" as const, command: "npm run test:quiet" }]
      : [{ kind: "test" as const, command: "npm run test:quiet" }];
    const mainIdentity = name === "mixed-prefix" ? commands[0]! : commands.at(-1)!;
    const samples = name === "brokered-queue-contrast" || name === "null-identity" ? { baseline: 5, brokered: 5 } : { baseline: 4, brokered: 5 };
    seedSamples(store, now, samples, mainIdentity.kind, mainIdentity.command, name);
    if (name === "baseline-fill" || name === "expired-baseline") seedSamples(store, now - 14 * 24 * 60 * 60 * 1000 - 1000,
      { baseline: 1, brokered: 0 }, mainIdentity.kind, mainIdentity.command, `${name}-expired`);
    if (name === "mixed-prefix") {
      for (const identity of commands.slice(1)) seedSamples(store, now, { baseline: 5, brokered: 5 }, identity.kind, identity.command, `${name}-${identity.kind}`);
    }
    if (name === "brokered-queue-contrast") {
      const db = join(fixedHome, ".maestro", "leases.db");
      admit(db, ctx.leaseDeps, { runId: "f8-signoff-occupier", attemptN: 1, checkout, commands: [{ kind: "test", command: "occupied" }], width: 1,
        rssBytes: 1024, priority: 0, holder: { pid: process.pid, start: "f8-signoff", bootId: "f8-signoff" }, proof: "f8-signoff-proof", waitUntil: null }, 1);
    }
    if (name === "never-started" || name === "host-failed") probedLoad = 8;
    let rawDispatch: any;
    let runId: string;
    try {
      rawDispatch = await dispatch(ctx, { role: "signoff", brief: `F8 ${name}`, cwd: checkout, test: true, setup: name === "mixed-prefix", detach: true });
      runId = rawDispatch.run_id;
    } catch (error) {
      if (name !== "host-failed" || !(error instanceof Error)) throw error;
      runId = /\(run_id: ([^)]+)\)/.exec(error.message)?.[1] ?? "";
      const failedRun = runId ? store.getRun(runId) : undefined;
      if (!failedRun) throw error;
      rawDispatch = failedRun.report ?? { run_id: runId, status: failedRun.status };
    }
    if (!runId) throw new Error("dispatch returned no run_id");
    let run = store.getRun(runId)!;
    const attempt = store.attempts(runId).at(-1)!;
    let loadSequence: Array<{ at: number; valid: boolean; load1?: number; threshold?: number }> | undefined;
    if (!new Set(["brokered-queue-contrast", "never-started", "host-failed"]).has(name) && run.concluded_at === undefined) {
      const endedAt = now + 1000;
      const isDone = name === "done" || ["baseline-fill", "expired-baseline", "mixed-prefix", "null-identity"].includes(name);
      const failed = !isDone;
      const stopReason = name === "stopped" ? "stop: sign-off" : name === "never-started" ? "never started" : name === "host-failed" ? "host failed: fake host" : "timeout";
      const loadNames = ["load-below", "load-equal", "load-above", "load-empty", "load-invalid", "load-late"];
      const threshold = 4;
      if (loadNames.includes(name)) {
        const values = name === "load-above" ? [3, 5] : name === "load-equal" ? [3, 4] : [1, 2];
        loadSequence = name === "load-empty" ? [] : name === "load-invalid"
          ? [{ at: endedAt - 1000, valid: false, threshold }]
          : values.map((load1, index) => ({ at: endedAt - (values.length - index) * 1000, valid: true, load1, threshold }));
        if (name === "load-late") loadSequence.push({ at: endedAt + 1, valid: true, load1: 9, threshold });
        writeFileSync(attempt.log_path.replace(/\.jsonl$/, ".load.json"), JSON.stringify(loadSequence));
        probedLoad = name === "load-above" ? 8 : name === "load-equal" ? 4 : name === "load-invalid" ? Number.NaN : 2;
      }
      const patch: Record<string, unknown> = { exit_code: isDone ? 0 : name === "timeout" || name.startsWith("load-") ? 124 : 127, ended_at: endedAt,
        ...(failed ? { stop_reason: stopReason, stop_requested_at: endedAt } : {}) };
      if (failed && name !== "stopped" && name !== "host-failed" && name !== "never-started") {
        if (name !== "load-empty") Object.assign(patch, { ...failureReading(hostProbe, threshold, endedAt), load_threshold: threshold });
      }
      if (isDone) writeFileSync(attempt.log_path, fixture("codex", "success"));
      store.casAttempt(runId, attempt.n, {}, patch as any);
      store.casRun(runId, {}, { status: isDone ? "done" : name === "stopped" ? "stopped" : name === "host-failed" ? "error" : name === "never-started" ? "never_started" : "timeout" });
    }
    const dispatched = rawDispatch;
    const statusReport = (await status(ctx, { ids: [runId] }))[0];
    const waited = await wait(ctx, [runId], 0, { tasks: false });
    const leases = leaseSummary(runId);
    const windowStart = now - 14 * 24 * 60 * 60 * 1000;
    const sampleSummary = commands.map(identity => {
      const rows = store.commandSamples.recent(checkout, identity.kind, identity.command, 20);
      return { identity: `${identity.kind}: ${identity.command}`, cohorts: Object.fromEntries(["baseline", "brokered"].map(cohort => [cohort, {
        complete_in_window: rows.filter(row => row.cohort === cohort && row.endedAt >= windowStart && row.exitCode === 0 && row.wallMs > 0).length,
        rows: rows.filter(row => row.cohort === cohort).map(row => ({ endedAt: row.endedAt, exitCode: row.exitCode, wallMs: row.wallMs, cpuRatio: row.cpuRatio, peakRssBytes: row.peakRssBytes })),
      }])) };
    });
    const observationPath = attempt.log_path.replace(/\.jsonl$/, ".load.json");
    const observations = existsSync(observationPath) ? JSON.parse(readFileSync(observationPath, "utf8")) : undefined;
    const latestAttempt = store.getAttempt(runId, attempt.n)!;
    console.log(`fixture ${JSON.stringify({ checkout, selected_identity: store.getRun(runId)?.cohort_identity ?? null, windowStart, samples: sampleSummary,
      ...(latestAttempt.exit_code === 0 ? { worker_output_note: "recorded fixture log; no model CLI was run" } : {}),
      ...(observations !== undefined ? { load_observations: observations } : {}),
      ...(latestAttempt.failure_at !== undefined ? { failure_reading: { at: latestAttempt.failure_at, valid: latestAttempt.failure_reading_valid ?? false,
        ...(latestAttempt.failure_load1 !== undefined ? { load1: latestAttempt.failure_load1 } : {}), threshold: latestAttempt.failure_threshold ?? latestAttempt.load_threshold ?? null } } : {}) })}`);
    console.log(`dispatch ${JSON.stringify(dispatched)}`);
    console.log(`status ${JSON.stringify(statusReport)}`);
    console.log(`wait ${JSON.stringify(waited)}`);
    console.log(`lease ${JSON.stringify(leases)}`);
    run = store.getRun(runId)!;
    void run;
  } finally { store.close(); }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
}
