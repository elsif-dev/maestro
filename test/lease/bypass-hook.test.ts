/**
 * Planned API (src/lease/hook.ts), per architecture.md "## Interfaces" and "## Data flow":
 *
 *   type HeldLeaseReader = (checkout: string, command: string) =>
 *     Array<{ ownerKey: string; runId: string | null; holderPid: number; holderStart: string; bootId: string }>;
 *   function ancestors(pid: number, procStart: (pid: number) => string | null): Array<{ pid: number; start: string }>;
 *   function decideLeaseHook(input: {
 *     payload: unknown; strategy: "deny" | "grant"; configured: ConfiguredCommand[];
 *     env: Record<string, string>; readGrants: HeldLeaseReader; ancestors: Array<{ pid: number; start: string }>;
 *     procStart: (pid: number) => string | null; bootId: string | null; execPath: string; scriptPath: string;
 *   }): HookDecision;
 *   type HookDecision =
 *     | { kind: "silent" }
 *     | { kind: "deny"; commands: string[]; json: string; events: BypassEvent[] }
 *     | { kind: "rewrite"; json: string }
 *     | { kind: "pass"; commands: string[]; events: BypassEvent[] };
 *
 * `readGrants` is contractually pre-filtered to live, granted, checkout/command-matching rows (the way
 * `readLeaseSummary` filters), so a dead holder, a queued row, and a prefix row never appear in its result.
 * A worker (`MAESTRO_RUN_ID`) passes on a matching `ownerKey` of `run:<id>`, `runId`, checkout, and
 * `command_key`, plus a live holder verified with `procStart` and boot id; worker grants do not require an
 * ancestor walk. A controller passes only when its live holder is a walked ancestor, or (daemon HTTP hook, #383)
 * when `callerHolds` says that holder sent the hook request.
 * The lease database path is resolved with `leaseDbPath(env, homedir)`.
 *
 * `runLeaseHook` (the CLI adapter Task 8 exports alongside `decideLeaseHook`) is not specified down to its
 * exact deps shape by the architecture doc; this file calls it with the deps below as the seam Task 8 must
 * implement: `{ payload, cwd, env, loadConfig, readGrants, now, deadlineMs, ancestors, bootId, execPath,
 * scriptPath, strategy, configured, appendEvent }` returning `{ exitCode, stdout, stderr }`.
 *
 * Neither export exists yet (Task 8). This file's import fails at load until then.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { decideLeaseHook, runLeaseHook } from "../../src/lease/hook.ts";
import { shellQuoteArgv } from "../../src/runtimes/runtime.ts";
import { admitExplicit, newProof, openLease, type LeaseDeps } from "../../src/lease/db.ts";
import { leaseDbPath } from "../../src/config/home.ts";
import { bootId as realBootId, procStart as realProcStart } from "../../src/runner/procs.ts";
import { commitInit, makeProject } from "../helpers/project.ts";
import { tempDir } from "../helpers/tmp.ts";

const configured = [{ kind: "test" as const, command: "npm run test:quiet" }];
const execPath = "/usr/bin/node";
const scriptPath = "/w/repo/src/cli/bin.ts";

function basePayload(command: string, over: Record<string, unknown> = {}) {
  return { tool_name: "Bash", tool_use_id: "tu1", tool_input: { command, ...over } };
}

function denyReason(commands: string): string {
  return `No granted CPU lease for ${commands}. Call lease_acquire with that command, then lease_poll until granted, run it once, and lease_release. workflow.lease_hook is deny. There is no CLI acquire command.`;
}

function backgroundReason(commands: string): string {
  return `No granted CPU lease for ${commands}. This command is backgrounded with &. The wrapper would release the lease when the shell exits, before the command finishes. Run it in the foreground: call lease_acquire with that command, then lease_poll until granted, run it once, and lease_release. There is no CLI acquire command.`;
}

function decide(over: Partial<Parameters<typeof decideLeaseHook>[0]> = {}) {
  return decideLeaseHook({
    payload: basePayload("npm run test:quiet"),
    strategy: "deny",
    configured,
    env: {},
    readGrants: () => [],
    ancestors: [],
    procStart: (pid: number) => pid === 7 ? "start-7" : pid === 42 ? "start-42" : null,
    bootId: "boot-a",
    execPath,
    scriptPath,
    ...over,
  });
}

test("F10 S2 deny prints the exact recovery JSON naming lease_acquire/poll/release for a worker and a controller", () => {
  for (const env of [{ MAESTRO_RUN_ID: "r1" }, {}]) {
    const result = decide({ env });
    assert.equal(result.kind, "deny");
    if (result.kind !== "deny") return;
    assert.deepEqual(result.commands, ["npm run test:quiet"]);
    const parsed = JSON.parse(result.json);
    assert.deepEqual(parsed, {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: denyReason("npm run test:quiet"),
      },
    });
    assert.equal(result.events.length, 1);
    assert.equal(result.events[0]!.outcome, "denied");
    assert.equal(result.events[0]!.command, "npm run test:quiet");
  }
});

test("F10 S2 deny names every distinct matched command in segment order", () => {
  const two = [{ kind: "test" as const, command: "npm run test:quiet" }, { kind: "setup" as const, command: "npm run setup" }];
  const result = decide({ payload: basePayload("npm run setup && npm run test:quiet"), configured: two });
  assert.equal(result.kind, "deny");
  if (result.kind !== "deny") return;
  assert.deepEqual(result.commands, ["npm run setup", "npm run test:quiet"]);
  assert.match(result.json, /npm run setup, npm run test:quiet/);
  assert.equal(result.events.length, 2);
});

test("F10 S3 a live worker grant (owner_key run:<id>, same run_id, live holder) passes silently", () => {
  const result = decide({
    env: { MAESTRO_RUN_ID: "r1" },
    readGrants: () => [{ ownerKey: "run:r1", runId: "r1", holderPid: 7, holderStart: "start-7", bootId: "boot-a" }],
    ancestors: [{ pid: 7, start: "start-7" }],
  });
  assert.equal(result.kind, "pass");
  if (result.kind !== "pass") return;
  assert.deepEqual(result.commands, ["npm run test:quiet"]);
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0]!.outcome, "passed");
});

test("F10 S3 a live worker holder outside the ancestor list passes silently", () => {
  const result = decide({
    env: { MAESTRO_RUN_ID: "r1" },
    readGrants: () => [{ ownerKey: "run:r1", runId: "r1", holderPid: 7, holderStart: "start-7", bootId: "boot-a" }],
    ancestors: [],
    procStart: (pid: number) => pid === 7 ? "start-7" : null,
  });
  assert.equal(result.kind, "pass");
  if (result.kind !== "pass") return;
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0]!.outcome, "passed");
});

test("F10 S3 a worker grant with a dead holder does not pass", () => {
  const result = decide({
    env: { MAESTRO_RUN_ID: "r1" },
    readGrants: () => [{ ownerKey: "run:r1", runId: "r1", holderPid: 7, holderStart: "old-start", bootId: "boot-a" }],
    ancestors: [],
    procStart: () => "new-start",
  });
  assert.equal(result.kind, "deny");
});

test("F10 S3 a worker row checkout differing from run.checkout does not pass", () => {
  const result = decide({
    env: { MAESTRO_RUN_ID: "r1" },
    checkout: "/run/checkout",
    readGrants: (checkout: string) => checkout === "/row/checkout"
      ? [{ ownerKey: "run:r1", runId: "r1", holderPid: 7, holderStart: "start-7", bootId: "boot-a" }]
      : [],
    ancestors: [],
    procStart: (pid: number) => pid === 7 ? "start-7" : null,
  });
  assert.equal(result.kind, "deny");
});

test("F10 S3 a worker grant for a different run_id does not pass", () => {
  const result = decide({
    env: { MAESTRO_RUN_ID: "r1" },
    readGrants: () => [{ ownerKey: "run:r2", runId: "r2", holderPid: 7, holderStart: "start-7", bootId: "boot-a" }],
    ancestors: [{ pid: 7, start: "start-7" }],
  });
  assert.equal(result.kind, "deny");
});

test("F10 S3 a worker grant whose holder is not actually live (not in the ancestor/process chain) does not pass", () => {
  const result = decide({
    env: { MAESTRO_RUN_ID: "r1" },
    readGrants: () => [{ ownerKey: "run:r1", runId: "r1", holderPid: 7, holderStart: "start-7", bootId: "boot-a" }],
    ancestors: [{ pid: 9, start: "start-9" }],
    procStart: () => null,
  });
  assert.equal(result.kind, "deny");
});

test("F10 S3 a boot id mismatch on an otherwise matching holder does not pass", () => {
  const result = decide({
    env: { MAESTRO_RUN_ID: "r1" },
    readGrants: () => [{ ownerKey: "run:r1", runId: "r1", holderPid: 7, holderStart: "start-7", bootId: "boot-stale" }],
    ancestors: [{ pid: 7, start: "start-7" }],
    bootId: "boot-a",
  });
  assert.equal(result.kind, "deny");
});

test("F10 S3 a controller grant passes when its live holder is an ancestor, regardless of owner_key", () => {
  const result = decide({
    env: {},
    readGrants: () => [{ ownerKey: "sess-secret", runId: null, holderPid: 42, holderStart: "start-42", bootId: "boot-a" }],
    ancestors: [{ pid: 101, start: "start-101" }, { pid: 42, start: "start-42" }],
  });
  assert.equal(result.kind, "pass");
});

test("F10 S3 a controller grant whose live holder is not an ancestor of the hook does not pass", () => {
  const result = decide({
    env: {},
    readGrants: () => [{ ownerKey: "sess-secret", runId: null, holderPid: 42, holderStart: "start-42", bootId: "boot-a" }],
    ancestors: [{ pid: 101, start: "start-101" }],
  });
  assert.equal(result.kind, "deny");
});

test("F10 S3 every distinct matched command must be covered for a pass", () => {
  const two = [{ kind: "test" as const, command: "npm run test:quiet" }, { kind: "setup" as const, command: "npm run setup" }];
  const result = decide({
    payload: basePayload("npm run setup && npm run test:quiet"),
    configured: two,
    env: { MAESTRO_RUN_ID: "r1" },
    ancestors: [{ pid: 7, start: "start-7" }],
    readGrants: (checkout, command) => command === "npm run test:quiet" ? [{ ownerKey: "run:r1", runId: "r1", holderPid: 7, holderStart: "start-7", bootId: "boot-a" }] : [],
  });
  assert.equal(result.kind, "deny");
});

test("F10 S3 a held lease on a backgrounded match still passes with no stdout", () => {
  const result = decide({
    payload: basePayload("npm run test:quiet &"),
    env: { MAESTRO_RUN_ID: "r1" },
    readGrants: () => [{ ownerKey: "run:r1", runId: "r1", holderPid: 7, holderStart: "start-7", bootId: "boot-a" }],
    ancestors: [{ pid: 7, start: "start-7" }],
  });
  assert.equal(result.kind, "pass");
});

test("F10 S3 decideLeaseHook never calls readGrants more than once per distinct matched command", () => {
  let calls = 0;
  decide({ readGrants: () => { calls++; return []; } });
  assert.equal(calls, 1);
});

test("F10 S4 grant rewrites a foreground match to a lease exec invocation carrying the tool-use id", () => {
  const result = decide({ strategy: "grant", payload: basePayload("npm run test:quiet", { extra: true }) });
  assert.equal(result.kind, "rewrite");
  if (result.kind !== "rewrite") return;
  const parsed = JSON.parse(result.json) as { hookSpecificOutput: { permissionDecision: string; updatedInput: Record<string, unknown> } };
  assert.equal(parsed.hookSpecificOutput.permissionDecision, "allow");
  const expected = shellQuoteArgv([execPath, scriptPath, "lease", "exec", "--tool-use-id", "tu1", "--", "npm run test:quiet"]);
  assert.equal(parsed.hookSpecificOutput.updatedInput.command, expected);
  assert.equal(parsed.hookSpecificOutput.updatedInput.extra, true);
});

test("F10 S4 a backgrounded match under grant is denied with the background reason, not rewritten", () => {
  const result = decide({ strategy: "grant", payload: basePayload("npm run test:quiet &") });
  assert.equal(result.kind, "deny");
  if (result.kind !== "deny") return;
  const parsed = JSON.parse(result.json) as { hookSpecificOutput: { permissionDecisionReason: string } };
  assert.equal(parsed.hookSpecificOutput.permissionDecisionReason, backgroundReason("npm run test:quiet"));
  assert.equal(result.events[0]!.outcome, "denied");
});

test("F10 S4 a backgrounded match under deny uses the ordinary deny reason", () => {
  const result = decide({ payload: basePayload("npm run test:quiet &"), strategy: "deny" });
  assert.equal(result.kind, "deny");
  if (result.kind !== "deny") return;
  const parsed = JSON.parse(result.json) as { hookSpecificOutput: { permissionDecisionReason: string } };
  assert.equal(parsed.hookSpecificOutput.permissionDecisionReason, denyReason("npm run test:quiet"));
});

test("F10 S4 a compound carrying both a foreground and a backgrounded match is denied, not rewritten", () => {
  const two = [{ kind: "test" as const, command: "npm run test:quiet" }, { kind: "setup" as const, command: "npm run setup" }];
  const result = decide({ strategy: "grant", payload: basePayload("npm run setup && npm run test:quiet &"), configured: two });
  assert.equal(result.kind, "deny");
});

test("F10 S4 tool_input.run_in_background: true does not itself background a foreground match", () => {
  const result = decide({ strategy: "grant", payload: basePayload("npm run test:quiet", { run_in_background: true }) });
  assert.equal(result.kind, "rewrite");
});

test("F10 S4 calling the decision twice on one payload returns equal JSON", () => {
  const payload = basePayload("npm run test:quiet");
  const a = decide({ strategy: "grant", payload });
  const b = decide({ strategy: "grant", payload });
  assert.deepEqual(a, b);
});

test("F10 S4 a non-match and an already-wrapped command are silent under either strategy", () => {
  for (const strategy of ["deny", "grant"] as const) {
    assert.deepEqual(decide({ strategy, payload: basePayload("npm run build") }), { kind: "silent" });
    assert.deepEqual(decide({ strategy, payload: basePayload("maestro lease exec -- npm run test:quiet") }), { kind: "silent" });
  }
});

function adapterDeps(over: Record<string, unknown> = {}) {
  const clock = { t: 0 };
  return {
    payload: JSON.stringify(basePayload("npm run test:quiet")),
    cwd: "/w/repo",
    env: {},
    strategy: "deny" as const,
    configured,
    loadConfig: () => ({ workflow: { test_command: "npm run test:quiet", lease_hook: "deny" }, roles: {} }),
    readGrants: () => [],
    now: () => clock.t,
    deadlineMs: 500,
    ancestors: [],
    bootId: "boot-a",
    execPath,
    scriptPath,
    appendEvent: () => undefined,
    ...over,
  };
}

test("F10 S9 a thrown snapshot read fails open silently with no event", () => {
  let appended = 0;
  const result = runLeaseHook(adapterDeps({ readGrants: () => { throw new Error("boom"); }, appendEvent: () => { appended++; } }));
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, "");
  assert.equal(appended, 0);
  assert.match(result.stderr, /lease hook failed open:/);
});

test("F10 S9 a read that passes the 500 ms deadline (by injected clock) fails open silently", () => {
  let appended = 0;
  let calls = 0;
  const clock = { t: 0 };
  const result = runLeaseHook(adapterDeps({
    now: () => clock.t,
    readGrants: () => { calls++; clock.t += 600; return []; },
    appendEvent: () => { appended++; },
  }));
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, "");
  assert.equal(appended, 0);
  assert.ok(calls >= 1);
});

test("F10 S9 a config load that throws fails open silently", () => {
  let appended = 0;
  const result = runLeaseHook(adapterDeps({ loadConfig: () => { throw new Error("bad config"); }, appendEvent: () => { appended++; } }));
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, "");
  assert.equal(appended, 0);
  assert.match(result.stderr, /lease hook failed open:/);
});

test("F10 S9 a missing leases.db (readGrants returning no rows, not throwing) is not a failure; the strategy still applies", () => {
  const result = runLeaseHook(adapterDeps({ readGrants: () => [] }));
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /"permissionDecision":"deny"/);
});

test("F10 S9 a controller deny survives a throwing event store open", () => {
  const expected = JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: denyReason("npm run test:quiet"),
    },
  });
  const result = runLeaseHook(adapterDeps({
    appendEvent: undefined,
    loadConfig: () => ({ dir: "/w/repo/.maestro", workflow: { test_command: "npm run test:quiet", lease_hook: "deny" }, roles: {} }),
    openStore: () => { throw new Error("event store unavailable"); },
  }));
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, expected);
});

test("F10 S4 the hook adapter uses the supplied CLI script path even when cwd differs", () => {
  const scriptPath = "/installed/maestro/dist/cli/bin.js";
  const result = runLeaseHook(adapterDeps({ strategy: "grant", cwd: "/unrelated/cwd", scriptPath, readGrants: () => [] }));
  assert.equal(result.exitCode, 0);
  const command = (JSON.parse(result.stdout) as { hookSpecificOutput: { updatedInput: { command: string } } }).hookSpecificOutput.updatedInput.command;
  assert.ok(command.includes(shellQuoteArgv([execPath, scriptPath, "lease", "exec", "--tool-use-id", "tu1", "--", "npm run test:quiet"])), command);
  assert.ok(!command.includes("/unrelated/cwd/src/cli/bin.ts"), command);
});

test("F10 S9 every fail-open path finishes well under 5 seconds using the injected clock, never a real sleep", () => {
  const start = Date.now();
  runLeaseHook(adapterDeps({ readGrants: () => { throw new Error("boom"); } }));
  assert.ok(Date.now() - start < 1000);
});

function realLeaseDeps(home: string, env: Record<string, string>): LeaseDeps {
  return {
    env, homedir: () => home, now: Date.now, procStart: realProcStart, bootId: realBootId,
    readMounts: () => "dev / ext4 rw 0 0",
    hostProbe: { load1: () => 0, freeMemBytes: () => null, cores: () => 24 },
  };
}

/** Grants an explicit lease in a real leases.db, the way `lease_acquire` would; returns its id. */
function grantExplicit(home: string, env: Record<string, string>, ownerKey: string, checkout: string, command: string, runId: string | null, holder: { pid: number; start: string; bootId: string }): number {
  const dbPath = leaseDbPath(env, () => home);
  const deps = realLeaseDeps(home, env);
  openLease(dbPath, deps);
  const outcome = admitExplicit(dbPath, deps, {
    ownerKey, checkout, command, commands: [{ kind: "explicit", command }],
    width: 1, rssBytes: 0, priority: 0, runId, attemptN: runId === null ? null : 1, holder, proof: newProof(), waitUntil: null,
  }, undefined, "immediate");
  assert.equal(outcome.ok, "granted");
  if (outcome.ok !== "granted") assert.fail("grantExplicit must return a granted id");
  return outcome.id;
}

/** The T296 rewrite wraps the original command in `lease exec --attach <id> ...` argv tokens. */
function assertAttachRewrite(stdout: string, leaseId: number, command: string): void {
  const parsed = JSON.parse(stdout) as { hookSpecificOutput: { permissionDecision: string; updatedInput: { command: string } } };
  assert.equal(parsed.hookSpecificOutput.permissionDecision, "allow");
  assert.ok(
    parsed.hookSpecificOutput.updatedInput.command.includes(
      shellQuoteArgv([execPath, scriptPath, "lease", "exec", "--attach", String(leaseId), "--tool-use-id", "tu1", "--", command]),
    ),
    parsed.hookSpecificOutput.updatedInput.command,
  );
}

test("F10 S3 a real leases.db grant for a worker rewrites to lease exec --attach", () => {
  const p = makeProject();
  const root = realpathSync(p.root);
  const home = tempDir("maestro-home-");
  const env = { MAESTRO_HOME: home, MAESTRO_RUN_ID: "r1" };
  p.store.insertRun({ id: "r1", role: "ts-writer", requested_tier: "sonnet", label: "", tags: {}, brief_path: "b", checkout: root, cwd: root, timeout_s: 60, created_at: Date.now(), status: "running" });
  const holder = { pid: process.pid, start: realProcStart(process.pid)!, bootId: realBootId()! };
  const leaseId = grantExplicit(home, env, "run:r1", root, "npm test", "r1", holder);
  const result = runLeaseHook({
    payload: JSON.stringify(basePayload("npm test")),
    cwd: root, env, ancestors: [{ pid: holder.pid, start: holder.start }],
    procStart: realProcStart, bootId: holder.bootId, execPath, scriptPath,
  });
  assert.equal(result.exitCode, 0);
  assertAttachRewrite(result.stdout, leaseId, "npm test");
  assert.equal(result.stderr, "");
});

test("F10 S3 a real leases.db grant for a controller holder in the ancestor list rewrites to --attach", () => {
  const p = makeProject();
  const root = realpathSync(p.root);
  const home = tempDir("maestro-home-");
  const env = { MAESTRO_HOME: home };
  const holder = { pid: process.pid, start: realProcStart(process.pid)!, bootId: realBootId()! };
  const leaseId = grantExplicit(home, env, "sess-secret", root, "npm test", null, holder);
  const result = runLeaseHook({
    payload: JSON.stringify(basePayload("npm test")),
    cwd: root, env, ancestors: [{ pid: 999999, start: "unrelated" }, { pid: holder.pid, start: holder.start }],
    procStart: realProcStart, bootId: holder.bootId, execPath, scriptPath,
  });
  assert.equal(result.exitCode, 0);
  assertAttachRewrite(result.stdout, leaseId, "npm test");
  assert.equal(result.stderr, "");
});

test("F10 S3 the worker hook resolves the run store and lease database from the main checkout, even when invoked from a linked worktree", () => {
  const p = makeProject();
  const root = realpathSync(p.root);
  commitInit(root);
  const wt = join(tempDir("maestro-wt-"), "wt");
  execFileSync("git", ["-C", root, "worktree", "add", "-q", wt, "-b", "lease-hook-side"]);
  const home = tempDir("maestro-home-");
  const env = { MAESTRO_HOME: home, MAESTRO_RUN_ID: "r1" };
  p.store.insertRun({ id: "r1", role: "ts-writer", requested_tier: "sonnet", label: "", tags: {}, brief_path: "b", checkout: root, cwd: root, timeout_s: 60, created_at: Date.now(), status: "running" });
  const holder = { pid: process.pid, start: realProcStart(process.pid)!, bootId: realBootId()! };
  const leaseId = grantExplicit(home, env, "run:r1", root, "npm test", "r1", holder);
  const result = runLeaseHook({
    payload: JSON.stringify(basePayload("npm test")),
    cwd: wt, env, ancestors: [{ pid: holder.pid, start: holder.start }],
    procStart: realProcStart, bootId: holder.bootId, execPath, scriptPath,
  });
  assert.equal(result.exitCode, 0);
  assertAttachRewrite(result.stdout, leaseId, "npm test");
  assert.equal(result.stderr, "");
});

// T296 S1/S2: the covered case is rewritten to `lease exec --attach`, carrying exactly the
// bypass events a pass would have produced; a covering row without a lease id stays a pass.
const coveredGrant = { ownerKey: "run:r1", runId: "r1", holderPid: 7, holderStart: "start-7", bootId: "boot-a" };
const coveredEnv = { MAESTRO_RUN_ID: "r1" };
const coveredAncestors = [{ pid: 7, start: "start-7" }];

test("S1 S2 a covered grant with a leaseId rewrites to --attach and keeps the passed events", () => {
  const pass = decide({ env: coveredEnv, ancestors: coveredAncestors, now: 1_000, readGrants: () => [{ ...coveredGrant }] });
  const rewrite = decide({ env: coveredEnv, ancestors: coveredAncestors, now: 1_000, readGrants: () => [{ ...coveredGrant, leaseId: 123 }] });
  assert.equal(pass.kind, "pass", "regression pin: no leaseId still passes");
  assert.equal(rewrite.kind, "rewrite");
  if (pass.kind !== "pass" || rewrite.kind !== "rewrite") return;
  assert.deepEqual(rewrite.events, pass.events);
  assert.equal(rewrite.events[0]!.outcome, "passed");
  const parsed = JSON.parse(rewrite.json) as { hookSpecificOutput: { permissionDecision: string; updatedInput: { command: string } } };
  assert.equal(parsed.hookSpecificOutput.permissionDecision, "allow");
  assert.ok(parsed.hookSpecificOutput.updatedInput.command.includes(
    shellQuoteArgv([execPath, scriptPath, "lease", "exec", "--attach", "123", "--tool-use-id", "tu1", "--", "npm run test:quiet"]),
  ), parsed.hookSpecificOutput.updatedInput.command);
});

// Regression: dedup is keyed on raw (see bypass-matcher.test.ts), so two distinct raw invocations
// of the same configured command are each checked for coverage separately; covering only the
// first must not rewrite the whole line to --attach.
test("S1 S2 covering only the first of two distinct file-argument raws denies, without an --attach rewrite", () => {
  const mix = [{ kind: "test" as const, command: "mix test" }];
  const firstRaw = "mix test test/a_test.exs";
  const result = decide({
    payload: basePayload("mix test test/a_test.exs && mix test test/b_test.exs"),
    configured: mix,
    env: coveredEnv,
    ancestors: coveredAncestors,
    readGrants: (_checkout: string, command: string) => command === firstRaw ? [{ ...coveredGrant, leaseId: 123 }] : [],
  });
  assert.equal(result.kind, "deny");
  if (result.kind !== "deny") return;
  assert.ok(!result.json.includes("--attach"), result.json);
});

// T296: the --attach rewrite must not swallow a backgrounding `&` — a covered background
// command stays a silent pass, as it did before leaseId/--attach existed.
test("S1 S2 a covered backgrounded command with a leaseId still passes silently, not --attach", () => {
  const result = decide({
    payload: basePayload("npm run test:quiet &"),
    env: coveredEnv,
    ancestors: coveredAncestors,
    readGrants: () => [{ ...coveredGrant, leaseId: 123 }],
  });
  assert.equal(result.kind, "pass");
  if (result.kind !== "pass") return;
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0]!.outcome, "passed");
});

test("S2 runLeaseHook records the passed event even when the covered result is a rewrite", () => {
  const events: Array<{ outcome: string; command: string }> = [];
  const result = runLeaseHook(adapterDeps({
    env: coveredEnv,
    ancestors: coveredAncestors,
    procStart: (pid: number) => (pid === 7 ? "start-7" : null),
    readGrants: () => [{ ...coveredGrant, leaseId: 77 }],
    appendEvent: (event: { outcome: string; command: string }) => events.push(event),
  }));
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /"permissionDecision":"allow"/);
  assert.ok(result.stdout.includes(shellQuoteArgv(["--attach", "77"])), result.stdout);
  assert.deepEqual(events.map(({ outcome, command }) => ({ outcome, command })), [{ outcome: "passed", command: "npm run test:quiet" }]);
});

// #335: a worker acquired one lease for a whole compound line (`mix deps.get && mix test <file>`),
// then ran that line with a pipe appended. The hook looked grants up by each matched heavy segment's
// exact command_key (`mix deps.get`), found none, and denied a command lease_acquire had just granted.
test("#335 a granted compound lease covers each heavy segment of the Bash line that runs it", () => {
  const p = makeProject();
  const root = realpathSync(p.root);
  const home = tempDir("maestro-home-");
  const env = { MAESTRO_HOME: home, MAESTRO_RUN_ID: "r1" };
  p.store.insertRun({ id: "r1", role: "ts-writer", requested_tier: "sonnet", label: "", tags: {}, brief_path: "b", checkout: root, cwd: root, timeout_s: 60, created_at: Date.now(), status: "running" });
  const holder = { pid: process.pid, start: realProcStart(process.pid)!, bootId: realBootId()! };
  const leaseId = grantExplicit(home, env, "run:r1", root, "npm test && echo  ok", "r1", holder);
  const command = "npm test && echo ok 2>&1 | tail -60";
  const result = runLeaseHook({
    payload: JSON.stringify(basePayload(command)),
    cwd: root, env, ancestors: [{ pid: holder.pid, start: holder.start }],
    procStart: realProcStart, bootId: holder.bootId, execPath, scriptPath,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.stderr, "");
  assertAttachRewrite(result.stdout, leaseId, command);
});

test("#335 a granted compound lease does not cover a heavy command it does not contain", () => {
  const p = makeProject();
  const root = realpathSync(p.root);
  const home = tempDir("maestro-home-");
  const env = { MAESTRO_HOME: home, MAESTRO_RUN_ID: "r1" };
  p.store.insertRun({ id: "r1", role: "ts-writer", requested_tier: "sonnet", label: "", tags: {}, brief_path: "b", checkout: root, cwd: root, timeout_s: 60, created_at: Date.now(), status: "running" });
  const holder = { pid: process.pid, start: realProcStart(process.pid)!, bootId: realBootId()! };
  grantExplicit(home, env, "run:r1", root, "echo ok && echo npm test", "r1", holder);
  const result = runLeaseHook({
    payload: JSON.stringify(basePayload("npm test")),
    cwd: root, env, ancestors: [{ pid: holder.pid, start: holder.start }],
    procStart: realProcStart, bootId: holder.bootId, execPath, scriptPath,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision, "deny");
});

test("#335 review: a heavy command redirected with &> is denied when uncovered and attached when covered", () => {
  const command = "npm run test:quiet &> out.log";
  const denied = decide({ payload: basePayload(command), env: coveredEnv, ancestors: coveredAncestors });
  assert.equal(denied.kind, "deny");
  const covered = decide({ payload: basePayload(command), env: coveredEnv, ancestors: coveredAncestors, readGrants: () => [{ ...coveredGrant, leaseId: 5 }] });
  assert.equal(covered.kind, "rewrite");
  if (covered.kind === "rewrite") assert.ok(covered.json.includes("--attach"), covered.json);
});

test("#383 a controller grant covers the hook when its live holder sent the request, and only then", () => {
  const grant = { ownerKey: "controller-key", runId: null, holderPid: 42, holderStart: "start-42", bootId: "boot-a" };
  assert.notEqual(decide({ readGrants: () => [grant], callerHolds: pid => pid === 42 }).kind, "deny");
  assert.equal(decide({ readGrants: () => [grant], callerHolds: () => false }).kind, "deny");
  assert.equal(decide({ readGrants: () => [{ ...grant, holderStart: "reused" }], callerHolds: () => true }).kind, "deny",
    "a reused pid is not the holder");
  assert.equal(decide({ env: { MAESTRO_RUN_ID: "r1" }, readGrants: () => [grant], callerHolds: () => true }).kind, "deny",
    "a worker run never borrows a controller's grant through the peer check");
});
