import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildAttempt, dispatch, UsageError } from "../../src/dispatch/launch.ts";
import { completedTestLog, prepareLogPath, sampleArtifactPath, testLogPath, withPrepare } from "../../src/dispatch/prepare.ts";
import { buildReport } from "../../src/dispatch/report.ts";
import { importAttemptSamples } from "../../src/runner/sample-import.ts";
import { CONFIG, commitInit, makeProject } from "../helpers/project.ts";
import { tempDir } from "../helpers/tmp.ts";
import { leaseDbPath } from "../../src/config/home.ts";
import { bootId, procStart } from "../../src/runner/procs.ts";

function withIdleLeaseProbe<T extends { env: Record<string, string> }>(ctx: T): T {
  return Object.assign(ctx, { leaseDeps: {
    env: ctx.env, homedir: () => ctx.env.HOME ?? "", now: () => Date.now(),
    procStart: (pid: number) => pid === process.pid ? "test-process-start" : procStart(pid), bootId: () => bootId(), readMounts: () => "rootfs / ext4 rw 0 0\n",
    hostProbe: { load1: () => 0, freeMemBytes: () => 8 * 1024 ** 3, cores: () => 24 },
  } });
}

function runWrapped(argv: string[], cwd: string, input?: string): { status: number | null; stdout: string } {
  const r = spawnSync(argv[0]!, argv.slice(1), { cwd, env: { ...process.env, MAESTRO_RUN_TOKEN: "secret" }, input: input ?? "", encoding: "utf8" });
  return { status: r.status, stdout: r.stdout };
}

/**
 * A stand-in for `MAESTRO_LEASE_NODE` (and the `maestro _lease adopt|release` it would run):
 * logs its full argv to `$LEASE_LOG`, one call per line, and exits `ADOPT_EXIT`/`RELEASE_EXIT`
 * (default 0) depending on whether "adopt" or "release" appears in its args.
 */
function leaseStub(dir: string): string {
  const stub = join(dir, "lease-stub.sh");
  writeFileSync(
    stub,
    "#!/bin/sh\n" +
      'echo "$@" >>"$LEASE_LOG"\n' +
      'case "$*" in\n' +
      '  *adopt*) exit "${ADOPT_EXIT:-0}" ;;\n' +
      '  *release*) exit "${RELEASE_EXIT:-0}" ;;\n' +
      "esac\n" +
      "exit 0\n",
  );
  chmodSync(stub, 0o755);
  return stub;
}

/** Runs a prepared argv with the lease bracket's env vars, as the dispatcher or waiter hand-off would set them. */
function runLeased(argv: string[], cwd: string, env: Record<string, string>): { status: number | null; stdout: string } {
  const r = spawnSync(argv[0]!, argv.slice(1), { cwd, env: { ...process.env, MAESTRO_RUN_TOKEN: "secret", ...env }, encoding: "utf8" });
  return { status: r.status, stdout: r.stdout };
}

test("F1 S13 lease bracket: adopt runs first, release runs on success, before exec", () => {
  const dir = tempDir("lease-prep-");
  const log = join(dir, "r.1.jsonl");
  const stub = leaseStub(dir);
  const leaseLog = join(dir, "lease.log");
  const argv = withPrepare(["sh", "-c", 'printf "%s/%s/%s/%s" "${MAESTRO_LEASE_ID:-u}" "${MAESTRO_LEASE_PROOF:-u}" "${MAESTRO_LEASE_NODE:-u}" "${MAESTRO_LEASE_MAIN:-u}" > workervars; echo worker >>"$LEASE_LOG"'], ["echo prepared"], log);
  const r = runLeased(argv, dir, {
    MAESTRO_LEASE_ID: "lease-1", MAESTRO_LEASE_PROOF: "proof-1",
    MAESTRO_LEASE_NODE: stub, MAESTRO_LEASE_MAIN: "main.js", LEASE_LOG: leaseLog,
  });
  assert.equal(r.status, 0);
  const kinds = readFileSync(leaseLog, "utf8").trim().split("\n").map((l) => (l.includes("adopt") ? "adopt" : l.includes("release") ? "release" : "worker"));
  assert.deepEqual(kinds, ["adopt", "release", "worker"]);
  // The worker never sees the lease id, proof, or the adopt/release wiring.
  assert.equal(readFileSync(join(dir, "workervars"), "utf8"), "u/u/u/u");
});

test("F1 S13 lease bracket: a non-zero release exits 127 and does not exec the worker", () => {
  const dir = tempDir("lease-prep-");
  const log = join(dir, "r.1.jsonl");
  const stub = leaseStub(dir);
  const leaseLog = join(dir, "lease.log");
  const argv = withPrepare(["touch", "worker-ran"], ["echo prepared"], log);
  const r = runLeased(argv, dir, {
    MAESTRO_LEASE_ID: "lease-1", MAESTRO_LEASE_PROOF: "proof-1",
    MAESTRO_LEASE_NODE: stub, MAESTRO_LEASE_MAIN: "main.js", LEASE_LOG: leaseLog, RELEASE_EXIT: "9",
  });
  assert.equal(r.status, 127);
  assert.equal(existsSync(join(dir, "worker-ran")), false);
  const kinds = readFileSync(leaseLog, "utf8").trim().split("\n").map((l) => (l.includes("adopt") ? "adopt" : "release"));
  assert.deepEqual(kinds, ["adopt", "release"]);
});

test("F1 S13 lease bracket: a failing prepare command still releases via the EXIT trap", () => {
  const dir = tempDir("lease-prep-");
  const log = join(dir, "r.1.jsonl");
  const stub = leaseStub(dir);
  const leaseLog = join(dir, "lease.log");
  const argv = withPrepare(["touch", "worker-ran"], ["echo compiling", "exit 5", "touch later"], log);
  const r = runLeased(argv, dir, {
    MAESTRO_LEASE_ID: "lease-1", MAESTRO_LEASE_PROOF: "proof-1",
    MAESTRO_LEASE_NODE: stub, MAESTRO_LEASE_MAIN: "main.js", LEASE_LOG: leaseLog,
  });
  assert.equal(r.status, 5);
  assert.equal(existsSync(join(dir, "worker-ran")), false);
  assert.equal(existsSync(join(dir, "later")), false);
  assert.match(readFileSync(prepareLogPath(log), "utf8"), /maestro prepare failed \(exit 5\): exit 5\n$/);
  const kinds = readFileSync(leaseLog, "utf8").trim().split("\n").map((l) => (l.includes("adopt") ? "adopt" : "release"));
  assert.deepEqual(kinds, ["adopt", "release"]);
});

test("F1 S13 lease bracket: a failing adopt stops before any setup, prepare, or test command", () => {
  const dir = tempDir("lease-prep-");
  const log = join(dir, "r.1.jsonl");
  const stub = leaseStub(dir);
  const leaseLog = join(dir, "lease.log");
  const argv = withPrepare(["touch", "worker-ran"], ["touch prepared"], log);
  const r = runLeased(argv, dir, {
    MAESTRO_LEASE_ID: "lease-1", MAESTRO_LEASE_PROOF: "proof-1",
    MAESTRO_LEASE_NODE: stub, MAESTRO_LEASE_MAIN: "main.js", LEASE_LOG: leaseLog, ADOPT_EXIT: "1",
  });
  assert.equal(r.status, 127);
  assert.equal(existsSync(join(dir, "prepared")), false);
  assert.equal(existsSync(join(dir, "worker-ran")), false);
  // #213: the message carries adopt's real status, so a rejected adopt reads apart from a missing command.
  assert.match(readFileSync(prepareLogPath(log), "utf8"), /maestro prepare failed \(exit 1\): lease adopt\n$/);
  assert.deepEqual(readFileSync(leaseLog, "utf8").trim().split("\n"), readFileSync(leaseLog, "utf8").trim().split("\n").filter((l) => l.includes("adopt")));
});

for (const [label, testCommand] of [["prepare", undefined], ["test", "echo test"]] as const) {
  test(`#213 ${label} script: an adopt whose command is missing reports exit 127, a rejected one its own status`, () => {
    const dir = tempDir("lease-prep-");
    const log = join(dir, "r.1.jsonl");
    const stub = leaseStub(dir);
    const argv = withPrepare(["touch", "worker-ran"], ["touch prepared"], log, testCommand);
    const base = { MAESTRO_LEASE_ID: "lease-1", MAESTRO_LEASE_PROOF: "proof-1", LEASE_LOG: join(dir, "lease.log") };
    const missing = runLeased(argv, dir, { ...base, MAESTRO_LEASE_NODE: join(dir, "no-such-node") });
    assert.equal(missing.status, 127);
    assert.match(readFileSync(prepareLogPath(log), "utf8"), /maestro prepare failed \(exit 127\): lease adopt\n$/);
    const rejected = runLeased(argv, dir, { ...base, MAESTRO_LEASE_NODE: stub, ADOPT_EXIT: "3" });
    assert.equal(rejected.status, 127);
    assert.match(readFileSync(prepareLogPath(log), "utf8"), /maestro prepare failed \(exit 3\): lease adopt\n$/);
    assert.equal(existsSync(join(dir, "prepared")), false);
    assert.equal(existsSync(join(dir, "worker-ran")), false);
  });
}

test("F1 S17: one lease bracket covers setup, role prepare, and the host test, released once before exec", () => {
  const dir = tempDir("lease-prep-");
  const log = join(dir, "r.1.jsonl");
  const stub = leaseStub(dir);
  const leaseLog = join(dir, "lease.log");
  const argv = withPrepare(["sh", "-c", 'echo worker >>"$LEASE_LOG"'], ["echo setup", "echo prepare"], log, "echo test");
  const r = runLeased(argv, dir, {
    MAESTRO_LEASE_ID: "lease-1", MAESTRO_LEASE_PROOF: "proof-1",
    MAESTRO_LEASE_NODE: stub, MAESTRO_LEASE_MAIN: "main.js", LEASE_LOG: leaseLog,
  });
  assert.equal(r.status, 0);
  const kinds = readFileSync(leaseLog, "utf8").trim().split("\n").map((l) => (l.includes("adopt") ? "adopt" : l.includes("release") ? "release" : "worker"));
  // Exactly one adopt and one release regardless of how many setup/prepare/test commands ran.
  assert.deepEqual(kinds, ["adopt", "release", "worker"]);
});

test("withPrepare leaves the argv alone when there is nothing to prepare", () => {
  assert.deepEqual(withPrepare(["codex", "exec"], [], "/r/x.1.jsonl"), ["codex", "exec"]);
});

test("prepare commands run in order in the cwd, outside the worker, before the worker execs", () => {
  const dir = tempDir("prep-");
  const log = join(dir, "r.1.jsonl");
  const argv = withPrepare(["sh", "-c", 'cat a b; printf "%s" "$(cat)"', "worker"], ["echo one > a", "echo two > b; echo noisy"], log);
  const r = runWrapped(argv, dir, "stdin-for-worker");
  assert.equal(r.status, 0);
  // The worker sees the prepared files and still gets its own stdin; prepare output stays out of the worker's stdout.
  assert.equal(r.stdout, "one\ntwo\nstdin-for-worker");
  const prep = readFileSync(prepareLogPath(log), "utf8");
  assert.match(prep, /\$ echo one > a\n/);
  assert.match(prep, /noisy\n/);
});

test("prepare commands do not see the worker's run token", () => {
  const dir = tempDir("prep-");
  const argv = withPrepare(["true"], ['printf "%s" "${MAESTRO_RUN_TOKEN-unset}" > tok'], join(dir, "r.1.jsonl"));
  assert.equal(runWrapped(argv, dir).status, 0);
  assert.equal(readFileSync(join(dir, "tok"), "utf8"), "unset");
});

test("a failing prepare command stops before the worker and exits with its code", () => {
  const dir = tempDir("prep-");
  const log = join(dir, "r.1.jsonl");
  const argv = withPrepare(["sh", "-c", "touch worker-ran"], ["echo compiling", "exit 3", "touch later"], log);
  assert.equal(runWrapped(argv, dir).status, 3);
  assert.equal(existsSync(join(dir, "worker-ran")), false);
  assert.equal(existsSync(join(dir, "later")), false);
  assert.match(readFileSync(prepareLogPath(log), "utf8"), /maestro prepare failed \(exit 3\): exit 3\n$/);
});

test("host test runs after prepare, records output and exit code, and still execs worker with stdin", () => {
  const dir = tempDir("test-command-");
  const log = join(dir, "r.1.jsonl");
  const argv = withPrepare(["sh", "-c", 'printf "worker:%s" "$(cat)"'], ["echo prepared > marker"], log, 'cat marker; echo "token:${MAESTRO_RUN_TOKEN-unset}"; echo test-output; exit 7');
  const r = runWrapped(argv, dir, "worker-input");
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "worker:worker-input");
  assert.equal(readFileSync(testLogPath(log), "utf8"), '$ cat marker; echo "token:${MAESTRO_RUN_TOKEN-unset}"; echo test-output; exit 7\nprepared\ntoken:unset\ntest-output\nmaestro test exit 7\n');
});

test("F3 S10 no-capacity sampling", () => {
  const dir = tempDir("f3-no-capacity-");
  const log = join(dir, "r.1.jsonl");
  const sampler = join(dir, "sample-stub.sh");
  writeFileSync(sampler, "#!/bin/sh\necho \"$*\" >>\"$SAMPLE_LOG\"\nwhile [ \"$1\" != -- ]; do shift; done\nshift\nexec sh -c \"$*\"\n");
  chmodSync(sampler, 0o755);
  const argv = withPrepare(["true"], [], log, "echo test-ran");
  const result = runLeased(argv, dir, { MAESTRO_SAMPLE_NODE: sampler, MAESTRO_SAMPLE_MAIN: "", MAESTRO_SAMPLE_RUN: "r1", MAESTRO_SAMPLE_ATTEMPT: "1", MAESTRO_SAMPLE_CHECKOUT: dir, SAMPLE_LOG: join(dir, "sample.log") });
  assert.equal(result.status, 0);
  assert.equal(existsSync(join(dir, "sample.log")), true);
  assert.equal(existsSync(leaseDbPath({ HOME: dir }, () => dir)), false);
});

test("F3 S10 reused test log appends no sample", () => {
  const p = treeProject();
  const ctx = p.ctx();
  ctx.cfg.workflow.test_command = "npm run test:quiet";
  const tier = ctx.cfg.tiers[0]!;
  const role = ctx.cfg.roles["ts-writer"]!;
  const run = { id: "f3-reused-test", role: role.name, requested_tier: tier.name, label: "", tags: { test: "true" }, brief_path: "b",
    checkout: p.root, cwd: p.root, timeout_s: 60, deadline_at: Date.now() + 60_000, created_at: Date.now(), status: "running" as const };
  p.store.insertRun(run);
  const first = buildAttempt(ctx, run, 1, { tier, model: tier.models[0]! }, role, "brief");
  p.store.insertAttempt(first);
  writeFileSync(testLogPath(first.log_path), "$ npm run test:quiet\n# pass 1\n# fail 0\nmaestro test exit 0\n");

  const reused = buildAttempt(ctx, run, 2, { tier, model: tier.models[0]! }, role, "brief");
  p.store.insertAttempt(reused);
  assert.equal(readFileSync(testLogPath(reused.log_path), "utf8"), readFileSync(testLogPath(first.log_path), "utf8"));
  const prefixPath = reused.log_path.replace(/\.jsonl$/, ".prefix.json");
  assert.equal(existsSync(prefixPath), false, "an attempt with only a reused test has no host prefix");
});

test("F3 S10 reused test preserves setup and prepare samples, without a test sample", () => {
  const p = treeProject();
  const ctx = p.ctx();
  ctx.cfg.workflow.test_command = "npm run test:quiet";
  ctx.cfg.workflow.setup_command = "true";
  const tier = ctx.cfg.tiers[0]!;
  const role = { ...ctx.cfg.roles["ts-writer"]!, prepare: ["true"] };
  const run = { id: "f3-reused-prefix", role: role.name, requested_tier: tier.name, label: "", tags: { setup: "true", test: "true" }, brief_path: "b",
    checkout: p.root, cwd: p.root, timeout_s: 60, deadline_at: Date.now() + 60_000, created_at: Date.now(), status: "running" as const };
  p.store.insertRun(run);
  const first = buildAttempt(ctx, run, 1, { tier, model: tier.models[0]! }, role, "brief");
  p.store.insertAttempt(first);
  writeFileSync(testLogPath(first.log_path), "$ npm run test:quiet\n# pass 1\n# fail 0\nmaestro test exit 0\n");

  const reused = buildAttempt(ctx, run, 2, { tier, model: tier.models[0]! }, role, "brief");
  p.store.insertAttempt(reused);
  const prefixPath = reused.log_path.replace(/\.jsonl$/, ".prefix.json");
  const prefix = JSON.parse(readFileSync(prefixPath, "utf8")) as { kind: string; command: string }[];
  assert.deepEqual(prefix, [{ kind: "setup", command: "true" }, { kind: "prepare", command: "true" }]);
  assert.equal(readFileSync(testLogPath(reused.log_path), "utf8"), readFileSync(testLogPath(first.log_path), "utf8"));

  const wrapped = withPrepare(["true"], prefix.map((entry) => entry.command), reused.log_path, undefined, ["setup", "prepare"]);
  const result = runLeased(wrapped, run.cwd, {
    MAESTRO_SAMPLE_NODE: process.execPath, MAESTRO_SAMPLE_MAIN: join(process.cwd(), "src/cli/bin.ts"),
    MAESTRO_SAMPLE_RUN: run.id, MAESTRO_SAMPLE_ATTEMPT: "2", MAESTRO_SAMPLE_CHECKOUT: run.checkout,
  });
  assert.equal(result.status, 0);
  assert.equal(existsSync(sampleArtifactPath(reused.log_path, 0)), true);
  assert.equal(existsSync(sampleArtifactPath(reused.log_path, 1)), true);
  assert.equal(existsSync(sampleArtifactPath(reused.log_path, 2)), false);

  importAttemptSamples(p.store, p.store.getRun(run.id)!, p.store.getAttempt(run.id, 2)!);
  assert.equal(p.store.commandSamples.recent(run.checkout, "setup", "true").filter((row) => row.runId === run.id).length, 1);
  assert.equal(p.store.commandSamples.recent(run.checkout, "prepare", "true").filter((row) => row.runId === run.id).length, 1);
  assert.equal(p.store.commandSamples.recent(run.checkout, "test", "npm run test:quiet").filter((row) => row.runId === run.id).length, 0);
});

test("F3 S11 wrapper compatibility", () => {
  const dir = tempDir("f3-wrapper-");
  const log = join(dir, "r.1.jsonl");
  const names = ["MAESTRO_SAMPLE_NODE", "MAESTRO_SAMPLE_MAIN", "MAESTRO_SAMPLE_RUN", "MAESTRO_SAMPLE_ATTEMPT", "MAESTRO_SAMPLE_CHECKOUT"];
  const sampler = join(dir, "sampler.sh");
  writeFileSync(sampler, `#!/bin/sh\nwhile [ "$1" != -- ]; do shift; done\nshift\nunset ${names.join(" ")}\nexec sh -c "$*"\n`);
  chmodSync(sampler, 0o755);
  const inspect = `printf '%s' "${names.map((n) => `\$\{${n}-unset\}`).join("/")}" > command-env`;
  const argv = withPrepare(["sh", "-c", `printf '%s' "${names.map((n) => `\$\{${n}-unset\}`).join("/")}" > worker-env`], [inspect], log, "exit 7");
  const result = runLeased(argv, dir, { MAESTRO_SAMPLE_NODE: sampler, MAESTRO_SAMPLE_MAIN: "", MAESTRO_SAMPLE_RUN: "r", MAESTRO_SAMPLE_ATTEMPT: "1", MAESTRO_SAMPLE_CHECKOUT: dir });
  assert.equal(result.status, 0);
  assert.equal(readFileSync(join(dir, "command-env"), "utf8"), names.map(() => "unset").join("/"));
  assert.equal(readFileSync(testLogPath(log), "utf8"), "$ exit 7\nmaestro test exit 7\n");
  assert.equal(readFileSync(join(dir, "worker-env"), "utf8"), names.map(() => "unset").join("/"));
});

test("F3 S11 bare worker has no sample env", async () => {
  const { runAttempt } = await import("../../src/runner/run.ts");
  const { openStore } = await import("../../src/store/sqlite.ts");
  const dir = tempDir("f3-bare-worker-");
  const store = openStore(join(dir, "maestro.db"));
  const names = ["MAESTRO_SAMPLE_NODE", "MAESTRO_SAMPLE_MAIN", "MAESTRO_SAMPLE_RUN", "MAESTRO_SAMPLE_ATTEMPT", "MAESTRO_SAMPLE_CHECKOUT"];
  store.insertRun({ id: "r", role: "x", requested_tier: "x", label: "", tags: {}, brief_path: "b", checkout: dir, cwd: dir, timeout_s: 60, created_at: 1, status: "running" });
  const bin = join(dir, "worker.sh");
  writeFileSync(bin, `#!/bin/sh\nprintf '%s' "${names.map((n) => `\$\{${n}-unset\}`).join("/")}" > '${join(dir, "env")}'\n`);
  chmodSync(bin, 0o755);
  store.insertAttempt({ run_id: "r", n: 1, tier: "x", runtime: "x", model: "x", argv: [bin], env: Object.fromEntries(names.map((n) => [n, "secret"])), mux: "none", launched_at: 1, log_path: join(dir, "r.1.jsonl") });
  await runAttempt({ store, runId: "r", n: 1, now: Date.now });
  assert.equal(readFileSync(join(dir, "env"), "utf8"), names.map(() => "unset").join("/"));
});

test("bare shell worker has no sample env", async () => {
  const { runAttempt } = await import("../../src/runner/run.ts");
  const { openStore } = await import("../../src/store/sqlite.ts");
  const dir = tempDir("bare-shell-worker-");
  const store = openStore(join(dir, "maestro.db"));
  const names = ["MAESTRO_SAMPLE_NODE", "MAESTRO_SAMPLE_MAIN", "MAESTRO_SAMPLE_RUN", "MAESTRO_SAMPLE_ATTEMPT", "MAESTRO_SAMPLE_CHECKOUT"];
  store.insertRun({ id: "r", role: "x", requested_tier: "x", label: "", tags: {}, brief_path: "b", checkout: dir, cwd: dir, timeout_s: 60, created_at: 1, status: "running" });
  const output = join(dir, "env");
  const script = `printf '%s' "${names.map((n) => `\$\{${n}-unset\}`).join("/")}" > '${output}'`;
  store.insertAttempt({ run_id: "r", n: 1, tier: "x", runtime: "x", model: "x", argv: ["/bin/sh", "-c", script], env: Object.fromEntries(names.map((n) => [n, "secret"])), mux: "none", launched_at: 1, log_path: join(dir, "r.1.jsonl") });
  await runAttempt({ store, runId: "r", n: 1, now: Date.now });
  assert.equal(readFileSync(output, "utf8"), names.map(() => "unset").join("/"));
});

test("a failing prepare command prevents the host test and worker", () => {
  const dir = tempDir("test-command-");
  const log = join(dir, "r.1.jsonl");
  const argv = withPrepare(["touch", "worker-ran"], ["exit 3"], log, "touch test-ran");
  assert.equal(runWrapped(argv, dir).status, 3);
  assert.equal(existsSync(join(dir, "worker-ran")), false);
  assert.equal(existsSync(join(dir, "test-ran")), false);
});

test("buildAttempt wraps the worker argv when the role has prepare commands", () => {
  const p = makeProject();
  const ctx = p.ctx();
  const tier = ctx.cfg.tiers[0]!;
  const run = { id: "prep-run", role: "explorer", requested_tier: tier.name, label: "", tags: {}, brief_path: "b",
    checkout: p.root, cwd: p.root, timeout_s: 60, deadline_at: Date.now() + 60_000, created_at: Date.now(), status: "running" as const };
  const role = ctx.cfg.roles.explorer!;
  const plain = buildAttempt(ctx, run, 1, { tier, model: tier.models[0]! }, role, "brief");
  const wrapped = buildAttempt(ctx, run, 2, { tier, model: tier.models[0]! }, { ...role, prepare: ["mix compile"] }, "brief");
  assert.deepEqual(wrapped.argv, withPrepare(plain.argv, ["mix compile"], wrapped.log_path));
  assert.notDeepEqual(wrapped.argv, plain.argv);
});

test("setup tagged attempts run workflow setup before role prepare, including retries", () => {
  const p = makeProject();
  const ctx = p.ctx();
  ctx.cfg.workflow.setup_command = "npm ci";
  const tier = ctx.cfg.tiers[0]!;
  const role = { ...ctx.cfg.roles["ts-writer"]!, prepare: ["mix compile"] };
  const run = { id: "setup-run", role: role.name, requested_tier: tier.name, label: "", tags: { setup: "true" }, brief_path: "b",
    checkout: p.root, cwd: p.root, timeout_s: 60, deadline_at: Date.now() + 60_000, created_at: Date.now(), status: "running" as const };
  for (const n of [1, 2]) {
    const a = buildAttempt(ctx, run, n, { tier, model: tier.models[0]! }, role, "brief");
    const unprepared = buildAttempt(ctx, { ...run, tags: {} }, n + 2, { tier, model: tier.models[0]! }, { ...role, prepare: undefined }, "brief");
    assert.deepEqual(a.argv, withPrepare(unprepared.argv, ["npm ci", "mix compile"], a.log_path, undefined, ["setup", "prepare"]));
  }
  ctx.cfg.workflow.setup_command = undefined;
  const withoutCommand = buildAttempt(ctx, run, 5, { tier, model: tier.models[0]! }, role, "brief");
  const baseline = buildAttempt(ctx, { ...run, tags: {} }, 5, { tier, model: tier.models[0]! }, role, "brief");
  assert.deepEqual(withoutCommand.argv, baseline.argv);
});

test("test tagged attempts run host tests after preparation and add the attempt log to the brief", () => {
  const p = makeProject();
  const ctx = p.ctx();
  ctx.cfg.workflow.test_command = "npm run test:quiet";
  const tier = ctx.cfg.tiers[0]!;
  const role = ctx.cfg.roles["ts-writer"]!;
  const run = { id: "test-run", role: role.name, requested_tier: tier.name, label: "", tags: { test: "true" }, brief_path: "b",
    checkout: p.root, cwd: p.root, timeout_s: 60, deadline_at: Date.now() + 60_000, created_at: Date.now(), status: "running" as const };
  const a = buildAttempt(ctx, run, 2, { tier, model: tier.models[0]! }, role, "brief");
  assert.equal(a.argv[0], "/bin/sh");
  assert.match(a.argv[2]!, /test_command=\$4/);
  assert.ok(a.argv.includes("npm run test:quiet"));
  const brief = a.argv.join("\n");
  assert.match(brief, /Maestro already ran `npm run test:quiet` on the host/);
  assert.match(brief, /test-run\.2\.test\.log/);
});

test("dispatch persists only its trusted setup flag and rejects setup for read roles", async () => {
  const p = makeProject();
  const ctx = withIdleLeaseProbe(p.ctx());
  const good = await dispatch(ctx, { role: "ts-writer", brief: "check", cwd: p.root, detach: true, setup: true, tags: { setup: "false" } }) as { run_id: string };
  assert.equal(p.store.getRun(good.run_id)?.tags.setup, "true");
  const spoof = await dispatch(ctx, { role: "ts-writer", brief: "check", cwd: p.root, detach: true, tags: { setup: "true" } }) as { run_id: string };
  assert.equal(p.store.getRun(spoof.run_id)?.tags.setup, undefined);
  await assert.rejects(dispatch(ctx, { role: "explorer", brief: "check", cwd: p.root, detach: true, setup: true }), UsageError);
});

test("dispatch persists only its trusted test flag and rejects test for read roles", async () => {
  const p = makeProject();
  const ctx = withIdleLeaseProbe(p.ctx());
  const good = await dispatch(ctx, { role: "ts-writer", brief: "check", cwd: p.root, detach: true, test: true, tags: { test: "false" } }) as { run_id: string };
  assert.equal(p.store.getRun(good.run_id)?.tags.test, "true");
  const spoof = await dispatch(ctx, { role: "ts-writer", brief: "check", cwd: p.root, detach: true, tags: { test: "true" } }) as { run_id: string };
  assert.equal(p.store.getRun(spoof.run_id)?.tags.test, undefined);
  await assert.rejects(dispatch(ctx, { role: "explorer", brief: "check", cwd: p.root, detach: true, test: true }), UsageError);
});

test("dispatch persists queue_child_of only from the trusted queueChildOf option (#176)", async () => {
  const p = makeProject();
  const ctx = withIdleLeaseProbe(p.ctx());
  const spoof = await dispatch(ctx, { role: "ts-writer", brief: "check", cwd: p.root, detach: true, tags: { queue_child_of: "someone" } }) as { run_id: string };
  assert.equal(p.store.getRun(spoof.run_id)?.tags.queue_child_of, undefined);
  const child = await dispatch(ctx, { role: "ts-writer", brief: "check", cwd: p.root, detach: true, queueChildOf: "queue-run", tags: { queue_child_of: "someone" } }) as { run_id: string };
  assert.equal(p.store.getRun(child.run_id)?.tags.queue_child_of, "queue-run");
});

test("a merge-queue child's brief tells it never to ask, and a routine run's does not (#401)", async () => {
  const p = makeProject();
  const ctx = withIdleLeaseProbe(p.ctx());
  const routine = await dispatch(ctx, { role: "ts-writer", brief: "check", cwd: p.root, detach: true }) as { run_id: string };
  const child = await dispatch(ctx, { role: "ts-writer", brief: "check", cwd: p.root, detach: true, queueChildOf: "queue-run" }) as { run_id: string };
  const briefOf = (id: string) => readFileSync(p.store.getRun(id)!.brief_path, "utf8");
  assert.doesNotMatch(briefOf(routine.run_id), /never call `ask`/);
  assert.match(briefOf(child.run_id), /^check\n\n.*never call `ask`/s);
});

test("dispatch warns only when setup was requested without a configured command", async () => {
  const p = makeProject();
  const ctx = withIdleLeaseProbe(p.ctx());
  const opts = { role: "ts-writer", brief: "check", cwd: p.root, detach: true };
  const missing = await dispatch(ctx, { ...opts, setup: true });
  assert.deepEqual(missing, { run_id: missing.run_id, warning: "setup requested but workflow.setup_command is not set; dependencies were not refreshed" });
  assert.equal("warning" in await dispatch(ctx, opts), false);
  ctx.cfg.workflow.setup_command = "true";
  assert.equal("warning" in await dispatch(ctx, { ...opts, setup: true }), false);
});

test("dispatch warns when test output is unavailable and combines missing-command warnings", async () => {
  const p = makeProject();
  const ctx = p.ctx();
  const opts = { role: "ts-writer", brief: "check", cwd: p.root, detach: true };
  ctx.cfg.workflow.test_command = "";
  const testOnly = await dispatch(ctx, { ...opts, test: true });
  assert.equal(testOnly.warning, "test requested but workflow.test_command is not set; the worker was given no test output");
  const both = await dispatch(ctx, { ...opts, setup: true, test: true });
  assert.equal(both.warning, "setup requested but workflow.setup_command is not set; dependencies were not refreshed; test requested but workflow.test_command is not set; the worker was given no test output");
  ctx.cfg.workflow.test_command = "true";
  assert.equal((await dispatch(ctx, { ...opts, test: true })).warning, undefined);
});

test("a report for a failed prepare names the failing command", () => {
  const dir = makeProject().runsDir;
  const run = {
    id: "r", role: "x", requested_tier: "t", label: "", tags: {}, brief_path: "b", checkout: dir, cwd: dir,
    timeout_s: 1, deadline_at: 1, created_at: 0, status: "running" as const,
  };
  const a = { run_id: "r", n: 1, tier: "t", runtime: "codex", model: "m", argv: [], env: {}, mux: "none", log_path: join(dir, "r.1.jsonl"), exit_code: 1 };
  const parse = () => ({ isError: true, result: "", tokens: { input: 0, output: 0, cache_read: 0, cache_write: 0 } });
  assert.equal(buildReport(run, [a], parse, dir, 0).result, "exit 1");
  writeFileSync(prepareLogPath(a.log_path), "$ mix compile\n** (CompileError) boom\nmaestro prepare failed (exit 1): mix compile\n");
  const report = buildReport(run, [a], parse, dir, 0);
  assert.equal(report.status, "error");
  assert.equal(report.result, "maestro prepare failed (exit 1): mix compile; see r.1.prepare.log");
});

test("a wrapped worker argv still reports its inbox injection", () => {
  const dir = makeProject().runsDir;
  const run = {
    id: "r", role: "x", requested_tier: "t", label: "", tags: {}, brief_path: "b", checkout: dir, cwd: dir,
    timeout_s: 1, deadline_at: 1, created_at: 0, status: "running" as const,
  };
  const parse = () => ({ isError: false, result: "", tokens: { input: 0, output: 0, cache_read: 0, cache_write: 0 } });
  const log = join(dir, "r.1.jsonl");
  const workers: [string, string[]][] = [
    ["claude", ["claude", "--mcp-config", "{}"]],
    ["codex", ["codex", "-c", "mcp_servers.maestro.command=node"]],
    ["grok", ["grok", "--allow", "MCPTool(maestro__inbox)"]],
  ];
  for (const [runtime, argv] of workers) {
    const a = { run_id: "r", n: 1, tier: "t", runtime, model: "m", argv: withPrepare(argv, ["mix compile"], log), env: {}, mux: "none", log_path: log, exit_code: 0 };
    assert.equal(buildReport(run, [a], parse, dir, 0).inbox, "ok", runtime);
  }
});

/** A committed project whose store and run logs are ignored, so attempt tree snapshots are stable. */
function treeProject() {
  const p = makeProject();
  writeFileSync(join(p.root, ".gitignore"), ".maestro/maestro.db*\n.maestro/runs/\n");
  commitInit(p.root);
  return p;
}

test("a fallback attempt reuses the earlier attempt's complete test log for the same tree and command (#165)", () => {
  const p = treeProject();
  const ctx = p.ctx();
  ctx.cfg.workflow.test_command = "npm run test:quiet";
  const tier = ctx.cfg.tiers[0]!;
  const role = ctx.cfg.roles["ts-writer"]!;
  const run = { id: "reuse-run", role: role.name, requested_tier: tier.name, label: "", tags: { test: "true" }, brief_path: "b",
    checkout: p.root, cwd: p.root, timeout_s: 60, deadline_at: Date.now() + 60_000, created_at: Date.now(), status: "running" as const };
  p.store.insertRun(run);
  const first = buildAttempt(ctx, run, 1, { tier, model: tier.models[0]! }, role, "brief");
  p.store.insertAttempt(first);
  // The first attempt's host test finished before the attempt hit its rate limit.
  writeFileSync(testLogPath(first.log_path), "$ npm run test:quiet\n# pass 3\n# fail 0\nmaestro test exit 0\n");
  const second = buildAttempt(ctx, run, 2, { tier, model: tier.models[0]! }, role, "brief");
  assert.ok(first.tree);
  assert.equal(second.tree, first.tree);
  // No host test this time: the worker reads a copy of attempt 1's log at its own path.
  assert.equal(second.argv.some((x) => /test_command=\$4/.test(x)), false);
  assert.equal(second.argv.includes("npm run test:quiet"), false);
  assert.equal(readFileSync(testLogPath(second.log_path), "utf8"), readFileSync(testLogPath(first.log_path), "utf8"));
  const brief = second.argv.join("\n");
  assert.match(brief, /reuse-run\.2\.test\.log/);
  assert.match(brief, /earlier attempt of this run/);
  p.store.insertAttempt(second);

  // A different command reruns the suite.
  ctx.cfg.workflow.test_command = "npm test";
  const changedCommand = buildAttempt(ctx, run, 3, { tier, model: tier.models[0]! }, role, "brief");
  assert.ok(changedCommand.argv.includes("npm test"));
  ctx.cfg.workflow.test_command = "npm run test:quiet";

  // A changed tree reruns the suite.
  writeFileSync(join(p.root, "edited.txt"), "new\n");
  const changedTree = buildAttempt(ctx, run, 3, { tier, model: tier.models[0]! }, role, "brief");
  assert.notEqual(changedTree.tree, first.tree);
  assert.ok(changedTree.argv.includes("npm run test:quiet"));
});

test("a fallback attempt reruns the host test when the earlier test log is incomplete (#165)", () => {
  const p = treeProject();
  const ctx = p.ctx();
  ctx.cfg.workflow.test_command = "npm run test:quiet";
  const tier = ctx.cfg.tiers[0]!;
  const role = ctx.cfg.roles["ts-writer"]!;
  const run = { id: "partial-run", role: role.name, requested_tier: tier.name, label: "", tags: { test: "true" }, brief_path: "b",
    checkout: p.root, cwd: p.root, timeout_s: 60, deadline_at: Date.now() + 60_000, created_at: Date.now(), status: "running" as const };
  p.store.insertRun(run);
  const first = buildAttempt(ctx, run, 1, { tier, model: tier.models[0]! }, role, "brief");
  p.store.insertAttempt(first);
  writeFileSync(testLogPath(first.log_path), "$ npm run test:quiet\n# pass 1\n");
  const second = buildAttempt(ctx, run, 2, { tier, model: tier.models[0]! }, role, "brief");
  assert.ok(second.argv.includes("npm run test:quiet"));
  assert.equal(existsSync(testLogPath(second.log_path)), false);
});

test("the reusable test log check wants the same command and a final exit line", () => {
  const dir = tempDir("test-reuse-");
  const log = join(dir, "r.1.jsonl");
  assert.equal(completedTestLog(log, "npm test"), null);
  writeFileSync(testLogPath(log), "$ npm test\nok\nmaestro test exit 1\n");
  assert.equal(completedTestLog(log, "npm test"), "$ npm test\nok\nmaestro test exit 1\n");
  assert.equal(completedTestLog(log, "npm test -- x"), null);
  writeFileSync(testLogPath(log), "$ npm test\nok\n");
  assert.equal(completedTestLog(log, "npm test"), null);
});

test("F8 S9 empty and reused-only host prefixes bypass cohort selection", async () => {
  const p = makeProject();
  const ctx = p.ctx();
  const report = await dispatch(ctx, { role: "ts-writer", brief: "b", cwd: p.root, detach: false }) as any;
  const run = p.store.getRun(report.run_id)! as any;
  assert.equal(run.cohort, "brokered");
  assert.equal(run.cohort_identity, null);
  assert.equal(run.had_host_prefix, false);
  p.store.close();

  const reused = treeProject();
  const reusedCtx = reused.ctx();
  reusedCtx.cfg.workflow.test_command = "npm run test:quiet";
  const role = reusedCtx.cfg.roles["ts-writer"]!;
  const tier = reusedCtx.cfg.tiers.find(item => item.name === role.default_tier)!;
  const reusedRun = { id: "f8-reused-only", role: role.name, requested_tier: tier.name, label: "", tags: { test: "true" }, brief_path: "b",
    checkout: reused.root, cwd: reused.root, timeout_s: 60, created_at: Date.now(), status: "running" as const };
  reused.store.insertRun(reusedRun);
  const first = buildAttempt(reusedCtx, reusedRun, 1, { tier, model: tier.models[0]! }, role, "brief");
  reused.store.insertAttempt(first);
  writeFileSync(testLogPath(first.log_path), "$ npm run test:quiet\n# pass 1\n# fail 0\nmaestro test exit 0\n");
  const second = buildAttempt(reusedCtx, reusedRun, 2, { tier, model: tier.models[0]! }, role, "brief", "fallback");
  assert.equal(existsSync(second.log_path.replace(/\.jsonl$/, ".prefix.json")), false, "reused test-only retry has no executable prefix or cohort opportunity");
  reused.store.close();
});

test("F8 S6 baseline dispatch begins pending, skips leases, and imports complete F3 host samples", async () => {
  const p = makeProject(`${CONFIG}workflow:\n  test_command: "true"\n`);
  const ctx = withIdleLeaseProbe(p.ctx());
  let firstStatus: string | undefined;
  const insertRun = ctx.store.insertRun.bind(ctx.store);
  (ctx.store as any).insertRun = (run: any) => { insertRun(run); firstStatus = ctx.store.getRun(run.id)?.status; };
  const report = await dispatch(ctx, { role: "ts-writer", brief: "b", cwd: p.root, test: true, detach: false }) as any;
  assert.equal(firstStatus, "pending");
  assert.equal(report.cohort, "baseline");
  assert.equal(existsSync(leaseDbPath(ctx.env, () => ctx.env.HOME!)), false);
  const sample = p.store.commandSamples.recent(p.root, "test", "true").find(row => row.runId === report.run_id);
  assert.ok(sample, "baseline host test must still produce a complete F3 sample");
  assert.equal((sample as any).cohort, "baseline");
  p.store.close();
});
