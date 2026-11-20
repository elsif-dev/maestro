import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { namedWorktreePath } from "../../src/worktree/worktree.ts";
import { tempDir } from "../helpers/tmp.ts";
import { ControllerReplacementAborted } from "../../src/mux/mux.ts";

/*
 * Pinned API for the implementation tasks:
 * restart(deps, ctx, { branches?: string[], cursor?: string }) returns
 * { busy: true } or { done: boolean, next?: string,
 *   restarted: { path, branch, sessionId, pane }[],
 *   skipped: { path, branch, reason }[], failed: { path, branch, reason }[] }.
 * Pages are bounded by the same work budget used by kickoff/wrapup. Invalid
 * (malformed or out-of-range) cursors reject with an error.
 * Every selected path appears in exactly one page-local outcome list. The
 * readClaudeSession(configDir, pid) helper reads sessions/<pid>.json and
 * returns the parsed session record or undefined when absent/malformed.
 * multiplexer exposes findController({ cwd, label }) for the current pane,
 * controllerState(ref), paneProcessInfo(ref), and replaceController(ref,
 * { cwd, sessionId, env }) -> { pane }. Restart does not write muxState: its
 * ref remains the worktree workspace reference, not the controller pane.
 * Controller launch env contains only the branch's port variables.
 * Process info is { pid, procStart? }, and state is
 * idle|working|blocked|unknown.
 */

const worktree = (branch: string) => namedWorktreePath("/repo", branch);
const porcelain = (...branches: string[]) => ["worktree /repo\nbranch refs/heads/main\n", ...branches.map((branch) => `worktree ${worktree(branch)}\nbranch refs/heads/${branch}\n`)].join("\n");

function fixture(branches = ["feat/a", "feat/b"]) {
  const calls: string[] = [];
  let locked = false;
  let elapsed = 0;
  const rows = branches.map((branch) => ({ branch, path: worktree(branch), ref: { pane: `old-${branch}` } }));
  const configDir = tempDir("maestro-restart-config-");
  mkdirSync(join(configDir, "sessions"));
  rows.forEach((row, index) => {
    for (const pid of [101 + index, 201 + index]) writeFileSync(join(configDir, "sessions", `${pid}.json`), JSON.stringify({
      pid, sessionId: `session-${pid}`, cwd: row.path, kind: "interactive", procStart: "start", status: "idle",
    }));
  });
  const heldRuns = [{ id: "worker-1", status: "running", attempt: 2, lease: "lease-1" }];
  const replaceEnvs: Array<Record<string, string>> = [];
  const tokenRows = new Map<string, unknown>();
  const ctx: any = {
    cfg: { mainCheckout: "/repo", multiplexer: "herdr" }, env: { HOME: "/home/test", CLAUDE_CONFIG_DIR: configDir },
    now: () => elapsed,
    store: {
      sessionLock: { acquire: () => { if (locked) return false; locked = true; calls.push("acquire"); return true; }, release: () => { locked = false; calls.push("release"); } },
      muxState: { get: (_kind: string, path: string) => { const row = rows.find((item) => item.path === path); return row ? JSON.stringify({ mux: "herdr", ref: row.ref }) : undefined; },
        set: (_kind: string, path: string, value: string) => { calls.push(`save:${path}:${value}`); } },
      ports: { list: () => [{ service: "api-service", port: 4301 }, { service: "web", port: 4302 }] },
      listRuns: () => heldRuns,
      insertToken: (row: { hash: string }) => { tokenRows.set(row.hash, row); },
      findToken: (hash: string) => tokenRows.get(hash),
      revokeTokens: () => {},
    },
  };
  const deps: any = {
    git: (...args: string[]) => args.includes("--porcelain") ? porcelain(...branches) : "",
    clock: { now: () => elapsed, sleep: async (ms: number) => { elapsed += ms; } },
    mux: {
      name: "herdr",
      findController: async ({ cwd }: { cwd: string }) => { const row = rows.find((item) => item.path === cwd); return row ? { state: "live", ref: row.ref } : { state: "absent" }; },
      controllerState: async () => "idle",
      paneProcessInfo: async (ref: any) => {
        const index = rows.findIndex((row) => ref.pane.includes(row.branch));
        return { pid: (ref.pane.includes("new") ? 201 : 101) + index, procStart: "start" };
      },
      replaceController: async (ref: any, input: any) => { calls.push(`replace:${ref.pane}:${input.sessionId}:${input.cwd}`); replaceEnvs.push(input.env); return { pane: { pane: `new-${ref.pane}` } }; },
    },
    readClaudeSession: async ({ pid }: any) => {
      calls.push(`read-session:${pid}`);
      try { return JSON.parse(readFileSync(join(configDir, "sessions", `${pid}.json`), "utf8")); } catch { return undefined; }
    },
  };
  return { ctx, deps, calls, rows, heldRuns, configDir, replaceEnvs, tokenRows, setElapsed(value: number) { elapsed = value; }, lock() { locked = true; }, unlock() { locked = false; } };
}

async function restartModule() {
  return await import("../../src/session/restart.ts");
}

test("Claude session reader reads only the requested PID file and rejects malformed JSON", async () => {
  const dir = tempDir("maestro-claude-session-");
  mkdirSync(join(dir, "sessions"));
  writeFileSync(join(dir, "sessions", "101.json"), JSON.stringify({ pid: 101, sessionId: "session-101", cwd: worktree("feat/a"), kind: "interactive", status: "idle" }));
  writeFileSync(join(dir, "sessions", "102.json"), "{");
  const { readClaudeSession } = await import("../../src/session/claude-session.ts");
  assert.deepEqual(await readClaudeSession(dir, 101), { pid: 101, sessionId: "session-101", cwd: worktree("feat/a"), kind: "interactive", status: "idle" });
  assert.equal(await readClaudeSession(dir, 102), undefined);
  assert.equal(await readClaudeSession(dir, 103), undefined);
});

test("restart enumerates live worktrees and filters exact requested branches", async () => {
  const { ctx, deps, calls, replaceEnvs } = fixture();
  const { restart } = await restartModule();
  const result = await restart(deps, ctx, { branches: ["feat/b"] });
  assert.deepEqual(result.restarted.map((row: any) => [row.branch, row.sessionId]), [["feat/b", "session-102"]]);
  assert.ok(calls.includes("read-session:102"));
  assert.ok(calls.includes(`replace:old-feat/b:session-102:${worktree("feat/b")}`));
  assert.equal(replaceEnvs[0]?.API_SERVICE_PORT, "4301");
  assert.equal(replaceEnvs[0]?.WEB_PORT, "4302");
  assert.equal(calls.some((call) => call.startsWith("save:")), false);
  assert.deepEqual(result.skipped, []);
  assert.equal(calls.some((call) => call.includes("feat/a")), false);
});

test("S33 replacement controller receives a fresh shared-daemon identity", async () => {
  const { ctx, deps, replaceEnvs, tokenRows } = fixture(["feat/a"]);
  ctx.env.MAESTRO_MCP_URL = "http://127.0.0.1:47990/mcp";
  ctx.env.MAESTRO_MCP_CALLER = "stale-parent-token";
  ctx.env.MAESTRO_MCP_CHECKOUT = "/wrong/checkout";
  const { restart } = await restartModule();
  const result = await restart(deps, ctx);
  assert.equal(result.restarted.length, 1);
  const env = replaceEnvs[0];
  assert.ok(env);
  assert.equal(env.API_SERVICE_PORT, "4301");
  assert.equal(env.WEB_PORT, "4302");
  assert.equal(env.MAESTRO_MCP_URL, "http://127.0.0.1:47990/mcp");
  assert.equal(env.MAESTRO_MCP_CHECKOUT, worktree("feat/a"));
  assert.match(env.MAESTRO_MCP_CALLER, /^[a-f0-9]{64}$/);
  assert.notEqual(env.MAESTRO_MCP_CALLER, ctx.env.MAESTRO_MCP_CALLER);
  const hash = createHash("sha256").update(env.MAESTRO_MCP_CALLER).digest("hex");
  assert.ok(tokenRows.has(hash), "fresh replacement token must be persisted in the project store");
});

test("restart verifies pane PID, cwd, interactive kind, and process start before using its session id", async () => {
  const { ctx, deps, configDir } = fixture(["feat/a"]);
  writeFileSync(join(configDir, "sessions", "101.json"), JSON.stringify({ pid: 101, sessionId: "verified", cwd: worktree("feat/a"), kind: "interactive", procStart: "start", status: "idle" }));
  const { restart } = await restartModule();
  const result = await restart(deps, ctx);
  assert.equal(result.restarted[0]?.sessionId, "verified");
  for (const [mismatch, reason] of [
    [{ pid: 102 }, "process changed"], [{ cwd: "/elsewhere" }, "session cwd mismatch"], [{ kind: "shell" }, "session not interactive"],
    [{ procStart: "different" }, "process changed"], [{ sessionId: "" }, "absent session id"],
  ] as const) {
    writeFileSync(join(configDir, "sessions", "101.json"), JSON.stringify({ pid: 101, sessionId: "wrong", cwd: worktree("feat/a"), kind: "interactive", procStart: "start", status: "idle", ...mismatch }));
    const next = await restart(deps, ctx);
    assert.equal(next.skipped[0]?.reason, reason, JSON.stringify(mismatch));
  }
});

test("restart reports a distinct reason for each failing identity check (#221)", async () => {
  const { restart } = await restartModule();
  {
    const { ctx, deps } = fixture(["feat/a"]);
    deps.mux.paneProcessInfo = async () => undefined;
    assert.equal((await restart(deps, ctx)).skipped[0]?.reason, "no pane process");
  }
  {
    const { ctx, deps } = fixture(["feat/a"]);
    deps.mux.paneProcessInfo = async () => ({ pid: 999, procStart: "start" });
    assert.equal((await restart(deps, ctx)).skipped[0]?.reason, "no session file");
  }
  {
    const { ctx, deps } = fixture(["feat/a"]);
    deps.mux.paneProcessInfo = async () => ({ pid: 101, procStart: "start", agentSessionId: "someone-else" });
    assert.equal((await restart(deps, ctx)).skipped[0]?.reason, "session id mismatch");
  }
  {
    const { ctx, deps, calls } = fixture(["feat/a"]);
    let reads = 0;
    deps.mux.paneProcessInfo = async () => (++reads >= 2 ? { pid: 101, procStart: "restarted" } : { pid: 101, procStart: "start" });
    const result = await restart(deps, ctx);
    assert.equal(result.skipped[0]?.reason, "process changed");
    assert.equal(calls.some((call) => call.startsWith("replace:")), false);
  }
});

test("restart uses the Claude child PID that the pane reports for a shell-hosted controller (#221)", async () => {
  const { ctx, deps, configDir } = fixture(["feat/a"]);
  // Kickoff and reboot-restored panes: the shell (pid 900) has no session file; its Claude child (pid 101) does.
  writeFileSync(join(configDir, "sessions", "101.json"), JSON.stringify({ pid: 101, sessionId: "child-session", cwd: worktree("feat/a"), kind: "interactive", procStart: "start", status: "idle" }));
  deps.mux.paneProcessInfo = async () => ({ pid: 101, procStart: "start", agentSessionId: "child-session" });
  const { restart } = await restartModule();
  const result = await restart(deps, ctx);
  assert.deepEqual(result.skipped, []);
  assert.equal(result.restarted[0]?.sessionId, "child-session");
});

test("restart skips when the session becomes waiting in the final pre-exit check", async () => {
  const { ctx, deps, calls, configDir } = fixture(["feat/a"]);
  let reads = 0;
  deps.readClaudeSession = async ({ pid }: any) => {
    reads++;
    const record = JSON.parse(readFileSync(join(configDir, "sessions", `${pid}.json`), "utf8"));
    if (reads >= 3) record.status = "waiting";
    return record;
  };
  deps.mux.replaceController = async (_ref: any, input: any) => {
    const abort = await input.beforeExit();
    if (abort) throw new ControllerReplacementAborted(abort);
    return { pane: { pane: "replacement" } };
  };
  const { restart } = await restartModule();
  const result = await restart(deps, ctx);
  assert.deepEqual(result.restarted, []);
  assert.equal(result.skipped[0]?.reason, "waiting on question");
  assert.deepEqual(result.failed, []);
  assert.equal(calls.some(call => call.startsWith("replace:")), false);
});

test("restart skips a session with procStart when live process start is unavailable", async () => {
  const { ctx, deps, calls } = fixture(["feat/a"]);
  deps.mux.paneProcessInfo = async () => ({ pid: 101 });
  const { restart } = await restartModule();
  const result = await restart(deps, ctx);
  assert.equal(result.skipped[0]?.reason, "process changed");
  assert.equal(calls.some((call) => call.startsWith("replace:")), false);
});

test("restart requires Herdr and Claude activity both idle and retains per-controller reasons", async () => {
  for (const [herdr, status, reason] of [
    ["working", "idle", /busy/i], ["blocked", "idle", /busy/i], ["unknown", "idle", /unknown/i],
    ["idle", "waiting", /waiting on question/i], ["idle", "busy", /busy/i], ["idle", "shell", /unknown/i], ["idle", "surprise", /unknown/i],
  ] as const) {
    const { ctx, deps } = fixture(["feat/a"]);
    deps.mux.controllerState = async () => herdr;
    deps.readClaudeSession = async ({ pid, cwd }: any) => ({ pid, cwd, kind: "interactive", procStart: "start", status, sessionId: "session" });
    const { restart } = await restartModule();
    const result = await restart(deps, ctx);
    assert.match(result.skipped[0]?.reason ?? "", reason);
  }
});

test("restart reports unsupported muxes, missing or ambiguous controllers, and per-path replacement failures", async () => {
  for (const mux of ["cmux", "none"]) {
    const { ctx, deps } = fixture(["feat/a"]); ctx.cfg.multiplexer = mux; deps.mux.name = mux;
    const { restart } = await restartModule();
    const result = await restart(deps, ctx);
    assert.match(result.skipped[0]?.reason ?? "", /unsupported/i);
  }
  const { ctx, deps, calls } = fixture(["feat/a", "feat/b"]);
  deps.mux.replaceController = async () => { throw new Error("split failed"); };
  const { restart } = await restartModule();
  const result = await restart(deps, ctx);
  assert.equal(result.failed.length, 2);
  assert.match(result.failed[0]?.reason ?? "", /split failed/i);
  assert.equal(calls.some((call) => call.startsWith("save:")), false);
});

test("restart reports absent, unknown, and requested branches that were not enumerated", async () => {
  for (const [state, reason] of [["absent", /absent/i], ["unknown", /unknown/i]] as const) {
    const { ctx, deps } = fixture(["feat/a"]);
    deps.mux.findController = async () => ({ state });
    const { restart } = await restartModule();
    const result = await restart(deps, ctx);
    assert.match(result.skipped[0]?.reason ?? "", reason);
  }
  const { ctx, deps } = fixture(["feat/a"]);
  const { restart } = await restartModule();
  const result = await restart(deps, ctx, { branches: ["feat/missing"] });
  assert.ok(result.skipped.some((row: any) => row.branch === "feat/missing" && /not found|unknown branch/i.test(row.reason)));
});

test("restart does not use the stored workspace ref when the controller pane ref is missing", async () => {
  const { ctx, deps, calls } = fixture(["feat/a"]);
  deps.mux.findController = async () => ({ state: "live" });
  const { restart } = await restartModule();
  const result = await restart(deps, ctx);
  assert.match(result.skipped[0]?.reason ?? "", /unknown controller/i);
  assert.equal(calls.some((call) => call.startsWith("replace:")), false);
  assert.equal(calls.some((call) => call.startsWith("save:")), false);
});

test("restart uses bounded cursor pages, preserves selected worktrees, and releases the lease", async () => {
  const { ctx, deps, calls, lock, unlock } = fixture(Array.from({ length: 8 }, (_, i) => `feat/${i}`));
  deps.mux.replaceController = async (ref: any, input: any) => {
    calls.push(`replace:${ref.pane}:${input.sessionId}:${input.cwd}:${JSON.stringify(input.env)}`);
    await deps.clock.sleep(20_000);
    return { pane: { pane: `new-${ref.pane}` } };
  };
  const { restart } = await restartModule();
  const first = await restart(deps, ctx);
  assert.equal(first.done, false); assert.ok(first.next);
  lock(); assert.deepEqual(await restart(deps, ctx, { cursor: first.next }), { busy: true });
  unlock();
  // The same cursor remains valid if enumeration order changes between pages.
  deps.git = (...args: string[]) => args.includes("--porcelain") ? porcelain(...Array.from({ length: 8 }, (_, i) => `feat/${i}`).reverse()) : "";
  const second = await restart(deps, ctx, { cursor: first.next });
  assert.equal(second.done, true);
  assert.deepEqual([...first.restarted, ...second.restarted].map((row: any) => row.path).sort(), Array.from({ length: 8 }, (_, i) => worktree(`feat/${i}`)).sort());
  assert.deepEqual(calls.filter((call) => call === "acquire" || call === "release").length, 4);
});

test("restart rejects malformed and out-of-range cursors", async () => {
  const { ctx, deps } = fixture(["feat/a"]);
  const { restart } = await restartModule();
  await assert.rejects(restart(deps, ctx, { cursor: "not-a-cursor" }), /cursor/i);
  await assert.rejects(restart(deps, ctx, { cursor: "999999" }), /cursor/i);
});

test("restart skips cursor targets missing from the current path and branch enumeration", async () => {
  const { ctx, deps, calls } = fixture(["feat/a"]);
  const { restart } = await restartModule();
  const cursor = JSON.stringify({ targets: [
    { path: "/arbitrary/path", branch: "feat/other" },
    { path: worktree("feat/a"), branch: "feat/changed" },
  ], index: 0 });
  const result = await restart(deps, ctx, { cursor });
  assert.deepEqual(result.skipped, [
    { path: "/arbitrary/path", branch: "feat/other", reason: "worktree not found" },
    { path: worktree("feat/a"), branch: "feat/changed", reason: "worktree not found" },
  ]);
  assert.equal(calls.some((call) => call.startsWith("replace:")), false);
});

test("restart leaves dispatched workers and their attempt and lease untouched", async () => {
  const { ctx, deps, heldRuns } = fixture(["feat/a"]);
  const before = structuredClone(heldRuns);
  const { restart } = await restartModule();
  await restart(deps, ctx);
  assert.deepEqual(heldRuns, before);
});
