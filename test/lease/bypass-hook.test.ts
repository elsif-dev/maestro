/**
 * Planned API (src/lease/hook.ts), per architecture.md "## Interfaces" and "## Data flow":
 *
 *   type HeldLeaseReader = (checkout: string, command: string) =>
 *     Array<{ ownerKey: string; runId: string | null; holderPid: number; holderStart: string; bootId: string }>;
 *   function ancestors(pid: number, procStart: (pid: number) => string | null): Array<{ pid: number; start: string }>;
 *   function decideLeaseHook(input: {
 *     payload: unknown; strategy: "deny" | "grant"; configured: ConfiguredCommand[];
 *     env: Record<string, string>; readGrants: HeldLeaseReader; ancestors: Array<{ pid: number; start: string }>;
 *     bootId: string | null; execPath: string; scriptPath: string;
 *   }): HookDecision;
 *   type HookDecision =
 *     | { kind: "silent" }
 *     | { kind: "deny"; commands: string[]; json: string; events: BypassEvent[] }
 *     | { kind: "rewrite"; json: string }
 *     | { kind: "pass"; commands: string[]; events: BypassEvent[] };
 *
 * `readGrants` is contractually pre-filtered to live, granted, checkout/command-matching rows (the way
 * `readLeaseSummary` filters), so a dead holder, a queued row, and a prefix row never appear in its result;
 * `decideLeaseHook` only has to decide ownership (worker) and ancestor liveness (worker and controller alike,
 * since the hook's parent process chain always includes the live holder for either caller).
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
import { decideLeaseHook, runLeaseHook } from "../../src/lease/hook.ts";
import { shellQuoteArgv } from "../../src/runtimes/runtime.ts";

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
