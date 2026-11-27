import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { newRunId } from "../../src/dispatch/ids.ts";
import { buildAttempt, dispatch, QUEUE_CHILD_TAG, hostAttempt, queueWorktreesOf, resolveQueueGitPaths, RoutingError, UsageError, type Ctx } from "../../src/dispatch/launch.ts";
import { buildReport, NEVER_STARTED, REPORT_KEYS, type Report } from "../../src/dispatch/report.ts";
import { resume } from "../../src/dispatch/resume.ts";
import { status } from "../../src/dispatch/status.ts";
import { wait } from "../../src/dispatch/wait.ts";
import { answer, askQuestion, openQuestions } from "../../src/inbox/inbox.ts";
import { mintToken, resolveToken } from "../../src/inbox/tokens.ts";
import type { Multiplexer } from "../../src/mux/mux.ts";
import { noneMux } from "../../src/mux/none.ts";
import { cmuxMux } from "../../src/mux/cmux.ts";
import { herdrMux } from "../../src/mux/herdr.ts";
import { fakeCmux } from "../helpers/fake-cmux.ts";
import { fakeHerdr } from "../helpers/fake-herdr.ts";
import { fakeMcpWorker } from "../helpers/fake-mcp-worker.ts";
import { procStart } from "../../src/runner/procs.ts";
import { stop } from "../../src/dispatch/stop.ts";
import { CONFIG, commitInit, countingMux, fakeClock, fixture, inertMux, makeProject, until, upProbe } from "../helpers/project.ts";

const runIdOf = (r: unknown): string => (r as { run_id: string }).run_id;
const MAIN = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "cli", "main.ts");

function queueOwner(root: string, remoteHead = true): string {
  commitInit(root);
  execFileSync("git", ["-C", root, "branch", "-M", "main"]);
  if (remoteHead) execFileSync("git", ["-C", root, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
  const owner = join(root, ".maestro", "worktrees", "owner-a");
  mkdirSync(dirname(owner), { recursive: true });
  execFileSync("git", ["-C", root, "worktree", "add", "-q", "-b", "owner-a", owner]);
  return owner;
}

test("queue sandbox protects the main checkout branch when origin/HEAD is absent", async () => {
  const p = makeProject();
  const owner = queueOwner(p.root, false);
  const id = runIdOf(await dispatch(p.ctx(), { role: "merge-queue", brief: "drain", cwd: p.root,
    detach: true, queueWorktrees: [owner] }));
  const a = p.store.getAttempt(id, 1)!;
  const settings = JSON.parse(a.argv[a.argv.indexOf("--settings") + 1]!);
  assert.ok(settings.sandbox.filesystem.denyWrite.includes(join(p.root, ".git", "refs", "heads", "main")));
});

test("dispatch records the controller checkout separately from the worker cwd checkout", async () => {
  const p = makeProject();
  commitInit(p.root);
  const workerCwd = `${p.root}-worker-cwd`;
  execFileSync("git", ["-C", p.root, "worktree", "add", "--detach", workerCwd, "HEAD"]);
  try {
    const out = await dispatch(p.ctx(), { role: "explorer", brief: "scope", cwd: workerCwd, controllerCwd: p.root, detach: true });
    const run = p.store.getRun(runIdOf(out))!;
    assert.equal(run.controller, realpathSync(p.root));
    assert.equal(realpathSync(run.checkout), realpathSync(workerCwd));
  } finally {
    execFileSync("git", ["-C", p.root, "worktree", "remove", "--force", workerCwd]);
  }
});

test("grok buildAttempt writes a private per-attempt agent file for fresh, retry and resume", () => {
  const p = makeProject();
  const ctx = p.ctx();
  const tier = { ...ctx.cfg.tiers[0]!, runtime: "grok" as const, name: "grok", models: ["grok-4.7"] };
  const role = ctx.cfg.roles.explorer!;
  const run = { id: "grok-run", role: "explorer", requested_tier: "grok", label: "", tags: {}, brief_path: "b",
    checkout: p.root, cwd: p.root, timeout_s: 60, deadline_at: Date.now() + 60_000, created_at: Date.now(), status: "running" as const };
  for (const [n, session] of [[1, undefined], [2, undefined], [3, "resume-session"]] as const) {
    const a = buildAttempt(ctx, run, n, { tier, model: "grok-4.7" }, role, "brief", undefined, session);
    const file = join(p.runsDir, `${run.id}.${n}.agent.md`);
    assert.equal(a.argv[a.argv.indexOf("--agent") + 1], file);
    assert.ok(existsSync(file));
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.ok(file.startsWith(`${p.runsDir}/`));
    const content = readFileSync(file, "utf8");
    const match = content.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
    assert.ok(match, content);
    const front = parseYaml(match[1]!) as { mcpServers?: unknown[]; hooks?: Record<string, unknown> };
    assert.ok(Array.isArray(front.mcpServers));
    assert.ok(front.hooks?.PostToolUse && front.hooks?.Stop && front.hooks?.SubagentStart);
    assert.match(match[2]!, /You explore/);
    if (session) assert.equal(a.argv[a.argv.indexOf("-r") + 1], session);
  }
});

test("grok agent-file write failure stops buildAttempt before a worker is hosted", () => {
  const p = makeProject();
  const ctx = p.ctx();
  const tier = { ...ctx.cfg.tiers[0]!, runtime: "grok" as const, name: "grok", models: ["grok-4.7"] };
  const run = { id: "blocked-file", role: "explorer", requested_tier: "grok", label: "", tags: {}, brief_path: "b",
    checkout: p.root, cwd: p.root, timeout_s: 60, deadline_at: Date.now() + 60_000, created_at: Date.now(), status: "running" as const };
  mkdirSync(join(p.runsDir, "blocked-file.1.agent.md"));
  assert.throws(() => buildAttempt(ctx, run, 1, { tier, model: "grok-4.7" }, ctx.cfg.roles.explorer!, "brief"), /EISDIR|directory/i);
  assert.equal(p.store.getAttempt(run.id, 1), undefined);
});

test("grok brief switches to --prompt-file only above the 100 KB boundary", () => {
  const p = makeProject();
  const ctx = p.ctx();
  const tier = { ...ctx.cfg.tiers[0]!, runtime: "grok" as const, name: "grok", models: ["grok-4.7"] };
  const run = { id: "boundary", role: "explorer", requested_tier: "grok", label: "", tags: {}, brief_path: join(p.runsDir, "boundary.brief.md"),
    checkout: p.root, cwd: p.root, timeout_s: 60, deadline_at: Date.now() + 60_000, created_at: Date.now(), status: "running" as const };
  const short = buildAttempt(ctx, run, 1, { tier, model: "grok-4.7" }, ctx.cfg.roles.explorer!, "x".repeat(100_000));
  assert.equal(short.argv.includes("--prompt-file"), false);
  assert.equal(short.argv[short.argv.indexOf("-p") + 1], "x".repeat(100_000));
  const long = buildAttempt(ctx, run, 2, { tier, model: "grok-4.7" }, ctx.cfg.roles.explorer!, "x".repeat(100_001));
  assert.equal(long.argv[long.argv.indexOf("--prompt-file") + 1], run.brief_path);
  assert.equal(long.argv.includes("-p"), false);
});

test("grok launch uses a fake binary and passes the written agent file to the worker", async () => {
  const cfg = CONFIG.replace("roles:\n", `  - name: grok-test
    runtime: grok
    models: [grok-4.7]
    context: 256000
    price: {input: 3, output: 15, cache_read: 0.75, cache_write: 3}
roles:
  grok-worker:
    description: Writes code.
    access: write
    default_tier: grok-test
    prompt: You write code.
`);
  const p = makeProject(cfg);
  p.bin("grok", { stdout: fixture("grok", "success") });
  const report = await dispatch(p.ctx(), { role: "grok-worker", brief: "Fix the bug.", cwd: p.root, detach: false }) as Report;
  assert.equal(report.status, "done");
  const calls = readFileSync(join(p.binDir, "grok.calls"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(calls.length, 1);
  const call = calls[0]!;
  const file = call.argv[call.argv.indexOf("--agent") + 1];
  assert.equal(file, join(p.runsDir, `${report.run_id}.1.agent.md`));
  assert.ok(existsSync(file));
  assert.equal(call.stdin, "");

});

test("buildAttempt mints issues scope only for a granted role", () => {
  const p = makeProject(CONFIG.replace("prompt: You explore.", "prompt: You explore.\n    grants: {issues: true}"));
  const ctx = p.ctx();
  const run = { id: "issue-grant", role: "explorer", requested_tier: "free-cloud", label: "", tags: {}, brief_path: "b", checkout: p.root, cwd: p.root, timeout_s: 60, deadline_at: Date.now() + 60_000, created_at: Date.now(), status: "running" as const };
  const tier = ctx.cfg.tiers.find((t) => t.name === "free-cloud")!;
  const granted = buildAttempt(ctx, run, 1, { tier, model: tier.models[0]! }, ctx.cfg.roles.explorer!, "b");
  assert.ok(resolveToken(p.store, granted.env.MAESTRO_RUN_TOKEN).scopes.includes("issues"));
  const denied = buildAttempt(ctx, { ...run, id: "issue-denied" }, 1, { tier, model: tier.models[0]! }, { ...ctx.cfg.roles.explorer!, grants: { ...ctx.cfg.roles.explorer!.grants, issues: false } }, "b");
  assert.equal(resolveToken(p.store, denied.env.MAESTRO_RUN_TOKEN).scopes.includes("issues"), false);
});

test("buildAttempt mints signoff scope only for a granting role", () => {
  const p = makeProject();
  const ctx = p.ctx();
  const run = { id: "signoff-grant", role: "explorer", requested_tier: "free-cloud", label: "", tags: {}, brief_path: "b", checkout: p.root, cwd: p.root, timeout_s: 60, deadline_at: Date.now() + 60_000, created_at: Date.now(), status: "running" as const };
  const tier = ctx.cfg.tiers.find((t) => t.name === "free-cloud")!;
  const granted = buildAttempt(ctx, run, 1, { tier, model: tier.models[0]! }, { ...ctx.cfg.roles.explorer!, grants: { ...ctx.cfg.roles.explorer!.grants, signoff: true } }, "b");
  assert.ok(resolveToken(p.store, granted.env.MAESTRO_RUN_TOKEN).scopes.includes("signoff"));
  const denied = buildAttempt(ctx, { ...run, id: "signoff-denied" }, 1, { tier, model: tier.models[0]! }, ctx.cfg.roles.explorer!, "b");
  assert.equal(resolveToken(p.store, denied.env.MAESTRO_RUN_TOKEN).scopes.includes("signoff"), false);
});

test("a --test run keeps its role's signoff scope and its brief treats the test output as context, not a narrowed task (#176)", () => {
  const p = makeProject();
  const ctx = p.ctx();
  ctx.cfg.workflow.test_command = "npm run test:quiet";
  const run = { id: "signoff-test-run", role: "explorer", requested_tier: "free-cloud", label: "", tags: { test: "true" }, brief_path: "b", checkout: p.root, cwd: p.root, timeout_s: 60, deadline_at: Date.now() + 60_000, created_at: Date.now(), status: "running" as const };
  const tier = ctx.cfg.tiers.find((t) => t.name === "free-cloud")!;
  const a = buildAttempt(ctx, run, 1, { tier, model: tier.models[0]! }, { ...ctx.cfg.roles.explorer!, grants: { ...ctx.cfg.roles.explorer!.grants, signoff: true } }, "verify and record verdicts");
  assert.ok(resolveToken(p.store, a.env.MAESTRO_RUN_TOKEN).scopes.includes("signoff"));
  const brief = a.argv.join("\n");
  assert.match(brief, /Maestro already ran `npm run test:quiet` on the host/);
  assert.match(brief, /does not narrow your task/);
  assert.doesNotMatch(brief, /only reports test results|edit nothing|do not record sign-off/i);
});

test("a merge-queue child gets no signoff scope even from a granting role, and its --test brief is report-only (#159)", () => {
  const p = makeProject();
  const ctx = p.ctx();
  ctx.cfg.workflow.test_command = "npm run test:quiet";
  const run = { id: "signoff-queue-run", role: "explorer", requested_tier: "free-cloud", label: "", tags: { test: "true", [QUEUE_CHILD_TAG]: "queue-run" }, brief_path: "b", checkout: p.root, cwd: p.root, timeout_s: 60, deadline_at: Date.now() + 60_000, created_at: Date.now(), status: "running" as const };
  const tier = ctx.cfg.tiers.find((t) => t.name === "free-cloud")!;
  const a = buildAttempt(ctx, run, 1, { tier, model: tier.models[0]! }, { ...ctx.cfg.roles.explorer!, grants: { ...ctx.cfg.roles.explorer!.grants, signoff: true } }, "b");
  assert.equal(resolveToken(p.store, a.env.MAESTRO_RUN_TOKEN).scopes.includes("signoff"), false);
  assert.match(a.argv.join("\n"), /This run only reports test results/);
  assert.doesNotMatch(a.argv.join("\n"), /does not narrow your task/);
});

test("F6: the queue-child qa suffix includes qa_result", () => {
  const p = makeProject();
  const ctx = p.ctx();
  ctx.cfg.workflow.test_command = "npm run test:quiet";
  const tier = ctx.cfg.tiers.find((t) => t.name === "free-cloud")!;
  const queueRun = { id: "qa-result-queue-run", role: "explorer", requested_tier: "free-cloud", label: "", tags: { test: "true", [QUEUE_CHILD_TAG]: "queue-run" }, brief_path: "b", checkout: p.root, cwd: p.root, timeout_s: 60, deadline_at: Date.now() + 60_000, created_at: Date.now(), status: "running" as const };
  const queueAttempt = buildAttempt(ctx, queueRun, 1, { tier, model: tier.models[0]! }, ctx.cfg.roles.explorer!, "b");
  assert.match(queueAttempt.argv.join("\n"), /Call qa_result exactly once with the totals and the failing test names\./);

  const nonQueueRun = { ...queueRun, id: "qa-result-non-queue-run", tags: { test: "true" } };
  const nonQueueAttempt = buildAttempt(ctx, nonQueueRun, 1, { tier, model: tier.models[0]! }, ctx.cfg.roles.explorer!, "b");
  assert.doesNotMatch(nonQueueAttempt.argv.join("\n"), /Call qa_result exactly once/);
});

test("buildAttempt includes inboxNudge with _inbox-pending and --run <run.id>", () => {
  const p = makeProject();
  const ctx = p.ctx();
  const run = { id: "test-run-123", role: "ts-writer", requested_tier: "sonnet", label: "", tags: {}, brief_path: "b", checkout: p.root, cwd: p.root, timeout_s: 60, deadline_at: Date.now() + 60_000, created_at: Date.now(), status: "running" as const };
  const tier = ctx.cfg.tiers.find((t) => t.name === "sonnet")!;
  const attempt = buildAttempt(ctx, run, 1, { tier, model: tier.models[0]! }, ctx.cfg.roles["ts-writer"]!, "b");
  // The attempt's env should have MAESTRO_AGENT_EVENT, but the inboxNudge is in the spec passed to the runtime
  // Check that the command includes the inbox nudge
  const settings = JSON.parse(attempt.argv[attempt.argv.indexOf("--settings") + 1]!);
  assert.ok(settings.hooks?.PostToolUse);
  assert.ok(settings.hooks?.Stop);
  const postToolUseCmd = settings.hooks.PostToolUse[0].hooks[0].command;
  const stopCmd = settings.hooks.Stop[0].hooks[0].command;
  assert.ok(postToolUseCmd.includes("_inbox-pending"));
  assert.ok(postToolUseCmd.includes("--run"));
  assert.ok(postToolUseCmd.includes(run.id));
  assert.ok(stopCmd.includes("_inbox-pending"));
  assert.ok(stopCmd.includes("--run"));
  assert.ok(stopCmd.includes(run.id));
});

test("buildAttempt records the run cwd tree and head", () => {
  const p = makeProject();
  // Ignore the store as real projects do: its -shm/-wal files change under the snapshot and would make the trees differ.
  writeFileSync(join(p.root, ".gitignore"), ".maestro/maestro.db*\n.maestro/runs/\n");
  commitInit(p.root);
  writeFileSync(join(p.root, "review.txt"), "uncommitted review contents");
  const ctx = p.ctx();
  const run = { id: "review-tree", role: "explorer", requested_tier: "free-cloud", label: "", tags: {}, brief_path: "b", checkout: p.root, cwd: p.root, timeout_s: 60, deadline_at: Date.now() + 60_000, created_at: Date.now(), status: "running" as const };
  const tier = ctx.cfg.tiers.find((t) => t.name === "free-cloud")!;
  const a = buildAttempt(ctx, run, 1, { tier, model: tier.models[0]! }, ctx.cfg.roles.explorer!, "b");
  const git = (...args: string[]) => execFileSync("git", ["-C", p.root, ...args], { env: ctx.env, encoding: "utf8" }).trim();
  assert.equal(a.head, git("rev-parse", "HEAD"));
  assert.notEqual(a.tree, git("rev-parse", "HEAD^{tree}"));
  git("add", "-A");
  assert.equal(a.tree, git("write-tree"));
});

test("non-detached dispatch returns its open question and concludes after the answer", async () => {
  const p = makeProject();
  fakeMcpWorker(p.binDir, "claude");
  const ctx = p.ctx({ self: [process.execPath, MAIN] });
  const out = await dispatch(ctx, { role: "ts-writer", brief: "pick a database", cwd: p.root, detach: false });
  const id = runIdOf(out);
  assert.equal(typeof id, "string");
  assert.deepEqual("pending" in out ? out.pending : undefined, [id]);
  assert.equal("questions" in out ? out.questions.length : 0, 1);
  if (!("questions" in out)) return;
  assert.equal(out.questions[0]!.run_id, id);
  answer(p.store, { kind: "controller", checkout: p.root }, out.questions[0]!.id, "sqlite", Date.now(), p.runsDir);
  const finished = await wait(ctx, [id]);
  assert.equal(finished.reports[0]!.status, "done");
  assert.match((finished.reports[0] as Report).result, /sqlite/);
});

test("non-detached resume returns its open question and concludes after the answer", async () => {
  const p = makeProject();
  const ctx = p.ctx({ self: [process.execPath, MAIN] });
  const parent = (await dispatch(ctx, { role: "ts-writer", brief: "first", cwd: p.root, detach: false })) as Report;
  fakeMcpWorker(p.binDir, "claude");
  const out = await resume(ctx, { runId: parent.run_id, brief: "continue", detach: false });
  const id = runIdOf(out);
  assert.equal(typeof id, "string");
  assert.notEqual(id, parent.run_id);
  assert.deepEqual("pending" in out ? out.pending : undefined, [id]);
  assert.equal("questions" in out ? out.questions.length : 0, 1);
  if (!("questions" in out)) return;
  assert.equal(out.questions[0]!.run_id, id);
  answer(p.store, { kind: "controller", checkout: p.root }, out.questions[0]!.id, "sqlite", Date.now(), p.runsDir);
  const finished = await wait(ctx, [id]);
  assert.equal(finished.reports[0]!.status, "done");
  assert.match((finished.reports[0] as Report).result, /sqlite/);
});

test("wait sends a finish notification for a herdr attempt", async () => {
  const p = makeProject();
  const fake = fakeHerdr(join(p.root, "herdrbin"));
  const env = { ...p.ctx().env, PATH: `${dirname(fake.bin)}:${p.ctx().env.PATH}` };
  const created = spawnSync(fake.bin, ["workspace", "create", "--label", "maestro", "--cwd", p.root], { env, encoding: "utf8" });
  assert.equal(created.status, 0, created.stderr);
  const pane = JSON.parse(created.stdout).result.root_pane;
  p.store.insertRun({ id: "r", role: "explorer", requested_tier: "free-cloud", label: "", tags: {}, brief_path: "b", checkout: p.root, cwd: p.root, timeout_s: 60, deadline_at: Date.now()+60000, created_at: Date.now(), status: "running" });
  const log = join(p.runsDir, "r.1.jsonl");
  writeFileSync(log, fixture("opencode", "success"));
  p.store.insertAttempt({ run_id: "r", n: 1, tier: "free-cloud", runtime: "opencode", model: "m", argv: [], env, mux: "herdr", pane_ref: { session: null, workspace: pane.workspace_id, tab: pane.tab_id, pane: pane.pane_id, terminal: pane.terminal_id }, launched_at: Date.now(), exit_code: 0, log_path: log });
  const result = await wait(p.ctx({ env }), ["r"]);
  assert.equal(result.reports[0]?.status, "done");
  assert.deepEqual(fake.state().notifications, [{ title: "maestro: explorer done", body: "ok", sound: "done" }]);
});

test("start and finish notices use exact copy; a rolled-back conclusion sends no finish notice", async () => {
  const p = makeProject();
  const fake = fakeCmux(join(p.root, "cmuxbin"), { retainDeadTabs: true });
  const runtimeDir = join(p.root, "cmux-runtime");
  mkdirSync(join(runtimeDir, `cmux-tui-${process.getuid!()}`), { recursive: true });
  writeFileSync(join(runtimeDir, `cmux-tui-${process.getuid!()}`, "maestro.sock"), "");
  const env = { ...p.ctx().env, PATH: `${dirname(fake.bin)}:${p.ctx().env.PATH}`, XDG_RUNTIME_DIR: runtimeDir, TERM: "xterm" };
  const mux = cmuxMux({ env, store: p.store, session: "maestro" });
  const ctx = p.ctx({ mux, env });
  const id = runIdOf(await dispatch(ctx, { role: "explorer", brief: "b", label: "review", cwd: p.root, detach: true }));
  const notice = () => fake.state().notifications.map(({ title, body, level }) => ({ title, body, level }));
  assert.deepEqual(notice(), [{ title: "maestro", body: "explorer@free-cloud started: review", level: "info" }]);
  askQuestion(p.store, { kind: "worker", runId: id }, "need help", undefined, Date.now(), p.runsDir);
  await until(() => p.store.getAttempt(id, 1)?.exit_code !== undefined);
  const crashing = { ...p.store, casDelivery: () => { throw new Error("simulated crash"); } };
  await assert.rejects(wait({ ...ctx, store: crashing }, [id]), /simulated crash/);
  assert.equal(notice().length, 1);
  await wait(ctx, [id]);
  assert.deepEqual(notice().at(-1), { title: "maestro: explorer done", body: "ok", level: "info" });
  assert.equal(notice().length, 2);
  await wait(ctx, [id]);
  assert.equal(notice().length, 2);
});

test("a failed fallback host sends the finish notice through the latest hosted attempt", async () => {
  const p = makeProject();
  p.bin("opencode", {
    stdout: fixture("opencode", "success"),
    byArgs: { "-m opencode/big-pickle": { stdout: fixture("opencode", "model_unavailable"), status: 1 } },
  });
  const fake = fakeCmux(join(p.root, "cmuxbin"), { retainDeadTabs: true });
  const runtimeDir = join(p.root, "cmux-runtime");
  mkdirSync(join(runtimeDir, `cmux-tui-${process.getuid!()}`), { recursive: true });
  writeFileSync(join(runtimeDir, `cmux-tui-${process.getuid!()}`, "maestro.sock"), "");
  const env = { ...p.ctx().env, PATH: `${dirname(fake.bin)}:${p.ctx().env.PATH}`, XDG_RUNTIME_DIR: runtimeDir, TERM: "xterm" };
  const inner = cmuxMux({ env, store: p.store, session: "maestro" });
  const mux: Multiplexer = { ...inner, host(o) { return o.n === 2 ? Promise.reject(new Error("pane busy")) : inner.host(o); } };
  const ctx = p.ctx({ mux, env });
  const id = runIdOf(await dispatch(ctx, { role: "explorer", brief: "b", cwd: p.root, detach: true }));
  const report = (await wait(ctx, [id])).reports[0] as Report;
  assert.equal(report.status, "error");
  assert.equal(p.store.getAttempt(id, 2)!.pane_ref, undefined);
  assert.ok(p.store.getAttempt(id, 1)!.pane_ref);
  const notices = fake.state().notifications.map(({ title, body, level }) => ({ title, body, level }));
  assert.deepEqual(notices, [
    { title: "maestro", body: "explorer@free-cloud started", level: "info" },
    { title: "maestro: explorer error", body: "killed: host failed: pane busy", level: "error" },
  ]);
});

test("newRunId: YYYYMMDDTHHMMSS-<role>-<hex6> in UTC", () => {
  const id = newRunId("ts-writer", Date.UTC(2026, 9, 16, 7, 8, 9));
  assert.match(id, /^20261016T070809-ts-writer-[0-9a-f]{6}$/);
  assert.notEqual(newRunId("x", 0), newRunId("x", 0));
});

test("S36/S25: three detached runs, waited together, report in the order asked", async () => {
  const p = makeProject();
  const ctx = p.ctx();
  const ids: string[] = [];
  for (const label of ["a", "b", "c"]) {
    const r = await dispatch(ctx, { role: "explorer", brief: `brief ${label}`, label, cwd: p.root, detach: true });
    assert.deepEqual(Object.keys(r), ["run_id"]);
    ids.push(runIdOf(r));
  }
  const order = [ids[2]!, ids[0]!, ids[1]!];
  const out = await wait(ctx, order);
  assert.deepEqual(out.pending, []);
  assert.deepEqual(out.reports.map((r) => r.run_id), order);
  for (const r of out.reports as Report[]) {
    assert.equal(r.status, "done");
    assert.equal(r.tier, "free-cloud");
    assert.equal(r.model, "opencode/big-pickle");
    assert.equal(r.result, "ok");
  }
  // S25: the attempt row records what it ran, where, and when.
  const run = p.store.getRun(ids[0]!)!;
  const a = p.store.getAttempt(ids[0]!, 1)!;
  assert.equal(run.cwd, p.root);
  assert.equal(run.label, "a");
  assert.equal(run.deadline_at, run.created_at + 5 * 60_000);
  assert.equal(a.tier, "free-cloud");
  assert.equal(a.model, "opencode/big-pickle");
  assert.equal(a.argv[0], "opencode");
  assert.ok(a.argv.includes("opencode/big-pickle"));
  assert.deepEqual(Object.keys(a.env).sort(), ["HOME", "LANG", "MAESTRO_AGENT_EVENT", "MAESTRO_INBOX_NUDGE", "MAESTRO_RUN_ID", "MAESTRO_RUN_TOKEN", "OPENCODE_CONFIG_CONTENT", "PATH"]);
  assert.equal(a.env.MAESTRO_RUN_ID, ids[0]);
  assert.deepEqual(JSON.parse(a.env.MAESTRO_AGENT_EVENT!), [process.execPath, ...p.ctx().self.slice(1), "_agent-event", `${ids[0]}/1`]);
  assert.equal(typeof a.launched_at, "number");
  assert.ok(a.pane_ref && typeof a.pane_ref === "object");
  assert.equal(a.log_path, join(p.runsDir, `${ids[0]}.1.jsonl`));
  assert.equal(readFileSync(join(p.runsDir, `${ids[0]}.brief.md`), "utf8"), "brief a");
  assert.ok(existsSync(join(p.runsDir, `${ids[0]}.1.view.log`)));
});

test("S37: wait --for runs out with the run pending; the next wait finishes it", async () => {
  const p = makeProject();
  p.bin("opencode", { stdout: fixture("opencode", "success"), sleep: 2500 });
  const ctx = p.ctx();
  const id = runIdOf(await dispatch(ctx, { role: "explorer", brief: "b", cwd: p.root, detach: true }));
  const first = await wait(ctx, [id], 1);
  assert.deepEqual(first, { reports: [], pending: [id], questions: [], tasks: [] });
  const second = await wait(ctx, [id]);
  assert.equal(second.reports[0]!.status, "done");
  assert.deepEqual(second.pending, []);
});

test("S38: a run past its timeout is killed and reported as timeout", async () => {
  const p = makeProject();
  p.bin("opencode", { sleep: "forever" });
  const ctx = p.ctx();
  const r = (await dispatch(ctx, { role: "explorer", brief: "b", cwd: p.root, detach: false, timeoutMin: 1 / 60 })) as Report;
  assert.equal(r.status, "timeout");
  assert.match(r.result, /timeout/);
  assert.equal(r.attempts.length, 1);
  assert.equal(r.attempts[0]!.outcome, "timeout");
});

test("S43: a detached run past its deadline is killed at wait time, with no runner process watching it", async () => {
  const p = makeProject();
  const now = Date.now();
  const id = "20260101T000000-explorer-ffffff";
  p.store.insertRun({
    id, role: "explorer", requested_tier: "free-cloud", label: "", tags: {}, brief_path: join(p.runsDir, `${id}.brief.md`),
    checkout: p.root, cwd: p.root, timeout_s: 60, deadline_at: now - 1000, created_at: now - 2000, status: "running",
  });
  // A real worker process stands in for a detached run whose runner subprocess
  // is not polling its own deadline: only `wait` is watching it here.
  const worker = spawn("sleep", ["1000"], { detached: true, stdio: "ignore" });
  const pid = await until(() => worker.pid);
  const start = await until(() => procStart(pid) ?? undefined);
  p.store.insertAttempt({
    run_id: id, n: 1, tier: "free-cloud", runtime: "opencode", model: "opencode/big-pickle", argv: ["sleep", "1000"],
    env: {}, mux: "none", log_path: join(p.runsDir, `${id}.1.jsonl`), launched_at: now - 2000,
    pid, pgid: pid, pid_start: Number(start),
  });
  const ctx = p.ctx();
  const r = (await wait(ctx, [id])).reports[0] as Report;
  assert.equal(r.status, "timeout");
  assert.match(r.result, /timeout/);
  assert.equal(p.store.getAttempt(id, 1)!.stop_reason, "timeout");
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  assert.ok(!alive());
});

test("S46: a pane that refuses a rerun ends the attempt with that refusal as its reason", async () => {
  const p = makeProject();
  p.bin("opencode", {
    stdout: fixture("opencode", "success"),
    byArgs: { "-m opencode/big-pickle": { stdout: fixture("opencode", "model_unavailable"), status: 1 } },
  });
  const inner = noneMux({ runsDir: p.runsDir, store: p.store });
  const mux: typeof inner = {
    ...inner,
    host(o) {
      if (o.n === 2) return Promise.reject(new Error("pane busy"));
      return inner.host(o);
    },
  };
  const ctx = p.ctx({ mux });
  const id = runIdOf(await dispatch(ctx, { role: "explorer", brief: "b", cwd: p.root, detach: true }));
  const r = (await wait(ctx, [id])).reports[0] as Report;
  assert.equal(r.status, "error");
  assert.equal(r.result, "killed: host failed: pane busy");
  assert.equal(r.attempts.length, 2);
  assert.equal(r.attempts[1]!.outcome, "error");
  assert.equal(p.store.getAttempt(id, 2)!.stop_reason, "host failed: pane busy");
});

test("S17/S23: model unavailable on the first model reruns on the tier's next model under the same run id", async () => {
  const p = makeProject();
  p.bin("opencode", {
    stdout: fixture("opencode", "success"),
    byArgs: { "-m opencode/big-pickle": { stdout: fixture("opencode", "model_unavailable"), status: 1 } },
  });
  const ctx = p.ctx();
  const id = runIdOf(await dispatch(ctx, { role: "explorer", brief: "b", cwd: p.root, detach: true }));
  const r = (await wait(ctx, [id])).reports[0] as Report;
  assert.equal(r.run_id, id);
  assert.equal(r.status, "done");
  assert.equal(r.attempts.length, 2);
  assert.deepEqual(r.attempts.map((a) => [a.n, a.tier, a.model, a.outcome]), [
    [1, "free-cloud", "opencode/big-pickle", "model_unavailable"],
    [2, "free-cloud", "opencode/nemotron-free", "done"],
  ]);
  assert.equal(r.model, "opencode/nemotron-free");
  assert.equal(r.fell_back, true);
  assert.equal(r.fell_back_reason, "model_unavailable");
  assert.equal(r.log, `.maestro/runs/${id}.2.jsonl`);
  assert.equal(p.calls("opencode").length, 2); // each attempt ran once
  // waiting on the run id again gives the same final outcome
  assert.deepEqual((await wait(ctx, [id])).reports[0], r);
});

test("rate-limited OpenCode attempt falls back and remains clear in the report", async () => {
  const p = makeProject();
  const limited = '{"type":"step_start","timestamp":1792612223261,"sessionID":"ses_x","part":{"type":"step-start"}}\n{"type":"error","timestamp":1792612223313,"sessionID":"ses_x","error":{"type":"provider.quota","message":"Rate limit exceeded. Please try again later.","status":429,"response":{"body":"{\\"type\\":\\"error\\",\\"error\\":{\\"type\\":\\"FreeUsageLimitError\\",\\"message\\":\\"Rate limit exceeded. Please try again later.\\"}}"}}}';
  p.bin("opencode", { stdout: fixture("opencode", "success"), byArgs: { "-m opencode/big-pickle": { stdout: limited, status: 1 } } });
  const ctx = p.ctx();
  const id = runIdOf(await dispatch(ctx, { role: "explorer", brief: "b", cwd: p.root, detach: false }));
  const r = p.store.getRun(id)!.report as Report;
  assert.equal(r.fell_back, true);
  assert.equal(r.fell_back_reason, "rate_limited");
  assert.equal(r.attempts[0]?.outcome, "rate_limited");
});

test("a 402 exhausted balance falls back like a rate limit and is recorded in the report (#119)", async () => {
  const p = makeProject();
  const exhausted = '{"type":"step_start","timestamp":1792612223261,"sessionID":"ses_x","part":{"type":"step-start"}}\n{"type":"error","timestamp":1792612223313,"sessionID":"ses_x","error":{"type":"provider.unknown","message":"API error (status 402 Payment Required): usage balance exhausted","status":402}}';
  p.bin("opencode", { stdout: fixture("opencode", "success"), byArgs: { "-m opencode/big-pickle": { stdout: exhausted, status: 1 } } });
  const id = runIdOf(await dispatch(p.ctx(), { role: "explorer", brief: "b", cwd: p.root, detach: false }));
  const r = p.store.getRun(id)!.report as Report;
  assert.equal(r.status, "done");
  assert.equal(r.fell_back, true);
  assert.equal(r.fell_back_reason, "rate_limited");
  assert.equal(r.attempts[0]?.outcome, "rate_limited");
});

test("provider error reruns with a partial-edit note and retains the original brief", async () => {
  const p = makeProject();
  const provider = ['{"type":"step_start","sessionID":"s"}', '{"type":"error","sessionID":"s","error":{"type":"provider.unknown","message":"Provider reported an error (finish_reason: error)","status":200}}'].join("\n");
  p.bin("opencode", { stdout: fixture("opencode", "success"), byArgs: { "-m opencode/big-pickle": { stdout: provider, status: 1 } } });
  const ctx = p.ctx();
  const r = await dispatch(ctx, { role: "explorer", brief: "Fix the provider bug.", cwd: p.root, detach: false }) as Report;
  assert.equal(r.status, "done");
  assert.equal(r.fell_back_reason, "provider_error");
  assert.equal(r.attempts[0]?.outcome, "provider_error");
  assert.deepEqual(r.attempts.map((a) => [a.model, a.outcome]), [["opencode/big-pickle", "provider_error"], ["opencode/nemotron-free", "done"]]);
  const retry = p.store.getAttempt(r.run_id, 2)!;
  assert.equal(retry.fallback_reason, "provider_error");
  assert.ok(retry.argv.at(-1)?.includes("Note: an earlier attempt of this run (free-cloud/opencode/big-pickle) ended mid-task with provider_error."));
  assert.ok(retry.argv.at(-1)?.endsWith("Fix the provider bug."));
});

test("model-unavailable reruns do not add a partial-edit note", async () => {
  const p = makeProject();
  p.bin("opencode", { stdout: fixture("opencode", "success"), byArgs: { "-m opencode/big-pickle": { stdout: fixture("opencode", "model_unavailable"), status: 1 } } });
  const r = await dispatch(p.ctx(), { role: "explorer", brief: "Fix the provider bug.", cwd: p.root, detach: false }) as Report;
  assert.equal(r.status, "done");
  const retry = p.store.getAttempt(r.run_id, 2)!;
  assert.equal(retry.fallback_reason, "model_unavailable");
  assert.ok(retry.argv.at(-1)?.endsWith("Fix the provider bug."));
  assert.ok(!retry.argv.at(-1)?.includes("earlier attempt"));
});

test("provider error note reaches a retry whose brief is passed by file", async () => {
  const p = makeProject();
  const provider = ['{"type":"step_start","sessionID":"s"}', '{"type":"error","sessionID":"s","error":{"type":"provider.unknown","message":"Provider reported an error","status":200}}'].join("\n");
  p.bin("opencode", { stdout: fixture("opencode", "success"), byArgs: { "-m opencode/big-pickle": { stdout: provider, status: 1 } } });
  const brief = "b".repeat(100_001);
  const r = await dispatch(p.ctx(), { role: "explorer", brief, cwd: p.root, detach: false }) as Report;
  assert.equal(r.status, "done");
  const retry = p.store.getAttempt(r.run_id, 2)!;
  const file = retry.argv[retry.argv.indexOf("-f") + 1]!;
  assert.ok(readFileSync(file, "utf8").startsWith("Note: an earlier attempt"));
  assert.ok(readFileSync(file, "utf8").endsWith(brief));
  assert.equal(readFileSync(p.store.getRun(r.run_id)!.brief_path, "utf8"), brief);
});

const midTaskRateLimit = [
  { type: "step_start", sessionID: "ses_x", part: { type: "step-start" } },
  { type: "tool_use", sessionID: "ses_x", part: { type: "tool", tool: "read", state: { input: { path: "src/main.ts" } } } },
  { type: "step_finish", sessionID: "ses_x", part: { type: "step-finish", tokens: { input: 120, output: 25 } } },
  { type: "step_start", sessionID: "ses_x", part: { type: "step-start" } },
  { type: "error", sessionID: "ses_x", error: { type: "provider.quota", message: "Rate limit exceeded. Please try again later.", status: 429, response: { body: '{"type":"error","error":{"type":"FreeUsageLimitError","message":"Rate limit exceeded. Please try again later."}}' } } },
].map((event) => JSON.stringify(event)).join("\n");

test("mid-task OpenCode rate limit falls back to another model", async () => {
  const p = makeProject();
  p.bin("opencode", { stdout: fixture("opencode", "success"), byArgs: { "-m opencode/big-pickle": { stdout: midTaskRateLimit, status: 1 } } });
  const report = await dispatch(p.ctx(), { role: "explorer", brief: "b", cwd: p.root, detach: false }) as Report;
  assert.equal(report.status, "done");
  assert.equal(report.fell_back, true);
  assert.equal(report.fell_back_reason, "rate_limited");
  assert.equal(report.attempts[0]?.model, "opencode/big-pickle");
  assert.equal(report.attempts[0]?.outcome, "rate_limited");
  assert.equal(report.attempts[1]?.model, "opencode/nemotron-free");
  assert.equal(report.attempts[1]?.outcome, "done");
});

test("rate limit then mid-step model unavailable climbs to a paid tier", async () => {
  const p = makeProject();
  const unavailable = '{"type":"step_start","timestamp":1793029450600,"sessionID":"ses_x","part":{"type":"step-start"}}\n{"type":"error","timestamp":1793029450673,"sessionID":"ses_x","error":{"type":"provider.invalid-request","message":"Upstream request failed: Model is unavailable.","status":400,"response":{"body":"{\\"error\\":{\\"type\\":\\"server_error\\",\\"message\\":\\"Upstream request failed: Model is unavailable.\\"}}"}}}';
  p.bin("opencode", { stdout: fixture("opencode", "success"), byArgs: {
    "-m opencode/big-pickle": { stdout: midTaskRateLimit, status: 1 },
    "-m opencode/nemotron-free": { stdout: unavailable, status: 1 },
  } });
  p.bin("codex", { stdout: fixture("codex", "success") });
  const report = await dispatch(p.ctx(), { role: "explorer", brief: "b", cwd: p.root, detach: false }) as Report;
  assert.equal(report.status, "done");
  assert.equal(report.fell_back, true);
  assert.equal(report.fell_back_reason, "model_unavailable");
  assert.deepEqual(report.attempts.map((a) => a.outcome), ["rate_limited", "model_unavailable", "done"]);
});

test("a new unpinned dispatch skips the recently rate-limited free-cloud model", async () => {
  const p = makeProject(CONFIG.replace("default_tier: free-cloud", "models: [free-cloud]"));
  const clock = fakeClock();
  const now = clock.now();
  p.store.insertRun({
    id: "seed-nemotron", role: "explorer", requested_tier: "free-cloud", label: "", tags: {},
    brief_path: "b", checkout: p.root, cwd: p.root, timeout_s: 60, deadline_at: now + 60_000,
    created_at: now - 2000, status: "done",
  });
  p.store.insertAttempt({
    run_id: "seed-nemotron", n: 1, tier: "free-cloud", runtime: "opencode", model: "opencode/nemotron-free",
    argv: [], env: {}, mux: "none", log_path: join(p.runsDir, "seed-nemotron.jsonl"),
    launched_at: now - 2000, ended_at: now - 1000, exit_code: 0,
  });
  p.bin("opencode", { stdout: fixture("opencode", "success"), byArgs: { "-m opencode/big-pickle": { stdout: midTaskRateLimit, status: 1 } } });
  const ctx = p.ctx({ now: clock.now });
  const first = await dispatch(ctx, { role: "explorer", brief: "first", cwd: p.root, detach: false }) as Report;
  assert.deepEqual(first.attempts.map((a) => [a.model, a.outcome]), [
    ["opencode/big-pickle", "rate_limited"],
    ["opencode/nemotron-free", "done"],
  ]);
  const usage = p.store.modelUsage(now - 24 * 60 * 60 * 1000);
  assert.equal(usage.find((u) => u.model === "opencode/big-pickle")?.attempts, 1);
  assert.equal(usage.find((u) => u.model === "opencode/nemotron-free")?.attempts, 2);
  const second = await dispatch(ctx, { role: "explorer", brief: "second", cwd: p.root, detach: false }) as Report;
  assert.equal(second.attempts[0]?.model, "opencode/nemotron-free");
  assert.match(second.tier_reason!, /cooling down: free-cloud opencode\/big-pickle \(rate limited\)/);
});

test("rate-limited top-tier attempt with no remaining model ends as a rate_limited error", async () => {
  const p = makeProject();
  p.bin("claude", { stdout: JSON.stringify({ type: "result", is_error: true, result: "Claude AI usage limit reached|1760000000" }), status: 1 });
  const r = await dispatch(p.ctx(), { role: "top", brief: "b", cwd: p.root, detach: false }) as Report;
  assert.equal(r.status, "error");
  assert.equal(r.attempts.length, 1);
  assert.equal(r.attempts[0]?.outcome, "rate_limited");
});

test("S18/S21: last model unavailable climbs to the next usable rung, skipping unreachable ones", async () => {
  const p = makeProject();
  p.bin("opencode", { stdout: fixture("opencode", "model_unavailable"), status: 1 });
  // luna and sol are codex: make codex unreachable, so the rerun lands on sonnet.
  const probe = { ...upProbe, onPath: (b: string) => b !== "codex" };
  const ctx = p.ctx({ probe });
  const r = (await dispatch(ctx, { role: "explorer", brief: "b", cwd: p.root, detach: false })) as Report;
  assert.equal(r.status, "done");
  assert.deepEqual(r.attempts.map((a) => [a.tier, a.model]), [
    ["free-cloud", "opencode/big-pickle"],
    ["free-cloud", "opencode/nemotron-free"],
    ["sonnet", "claude-sonnet-5"],
  ]);
  assert.equal(r.runtime, "claude");
  assert.equal(r.fell_back_reason, "model_unavailable");
});

test("a daemon startup failure on rerun concludes that run and wait reports the other run", async () => {
  const p = makeProject();
  const probe = { ...upProbe, onPath: (b: string) => b !== "codex" };
  // Both first attempts (opencode) reach the daemon; it fails only for the rerun (#299).
  let ensures = 0;
  const ctx = p.ctx({ probe, mcpDaemon: async () => {
    if (++ensures > 2) throw new Error("pid 123 exited before becoming healthy");
    return { url: "http://127.0.0.1:47990/mcp" };
  } });
  const good = runIdOf(await dispatch(ctx, { role: "explorer", brief: "good", cwd: p.root, detach: true }));
  await until(() => p.store.getAttempt(good, 1)?.exit_code !== undefined);
  p.bin("opencode", { stdout: fixture("opencode", "model_unavailable"), status: 1 });
  const bad = runIdOf(await dispatch(ctx, { role: "explorer", brief: "bad", cwd: p.root, detach: true }));
  const result = await wait(ctx, [bad, good]);
  assert.deepEqual(result.pending, []);
  const [failure, success] = result.reports as Report[];
  assert.equal(failure?.status, "error");
  assert.match(failure?.result ?? "", /pid 123 exited before becoming healthy/);
  assert.match(failure?.result ?? "", /MAESTRO_MCP_DAEMON=off/);
  assert.equal(success?.status, "done");
});

test("a daemon failure during rerun does not overwrite a newer attempt or concluded run", async () => {
  for (const race of ["newer", "concluded"] as const) {
    const p = makeProject();
    const probe = { ...upProbe, onPath: (b: string) => b !== "codex" };
    p.bin("opencode", { stdout: fixture("opencode", "model_unavailable"), status: 1 });
    let id = "";
    let failures = 0;
    let ensures = 0;
    const ctx = p.ctx({ probe, mcpDaemon: async () => {
      // Attempts 1 and 2 (opencode) reach the daemon; it fails only when choosing attempt 3 (#299).
      if (++ensures <= 2) return { url: "http://127.0.0.1:47990/mcp" };
      failures++;
      if (race === "newer") {
        const run = p.store.getRun(id)!;
        const tier = ctx.cfg.tiers.find(t => t.runtime === "opencode")!;
        p.store.insertAttempt(buildAttempt(ctx, run, 3, { tier, model: "opencode/nemotron-free" },
          ctx.cfg.roles.explorer!, "b", "model_unavailable"));
      } else {
        p.store.casRun(id, {}, { concluded_at: ctx.now() });
      }
      throw new Error("daemon race");
    } });
    id = runIdOf(await dispatch(ctx, { role: "explorer", brief: "b", cwd: p.root, detach: true }));
    await until(() => p.store.getAttempt(id, 1)?.exit_code !== undefined);
    await wait(ctx, [id], 0);
    await until(() => p.store.getAttempt(id, 2)?.exit_code !== undefined);
    await wait(ctx, [id], 0);
    assert.equal(failures, 1);
    assert.equal(p.store.getAttempt(id, 1)?.stop_reason, undefined);
    assert.equal(p.store.getAttempt(id, 2)?.stop_reason, undefined);
    if (race === "newer") assert.equal(p.store.getAttempt(id, 3)?.stop_reason, undefined);
    else assert.ok(p.store.getRun(id)?.concluded_at !== undefined);
  }
});

test("merge-queue retry keeps the dispatch-time owner-worktree allowlist", async () => {
  const p = makeProject();
  const ownerDir = queueOwner(p.root);
  p.bin("claude", { stdout: fixture("claude", "success"), byArgs: { "claude-sonnet-5": { stdout: fixture("claude", "model_unavailable"), status: 1 } } });
  const ctx = p.ctx();
  const r = await dispatch(ctx, { role: "merge-queue", brief: "drain", cwd: p.root, detach: false, queueWorktrees: [ownerDir] }) as Report;
  assert.equal(r.status, "done");
  assert.deepEqual(r.attempts.map((a) => a.model), ["claude-sonnet-5", "claude-opus-5-5"]);
  const real = realpathSync(ownerDir);
  const common = realpathSync(join(p.root, ".git"));
  const gitdir = realpathSync(join(common, "worktrees", "owner-a"));
  for (const n of [1, 2]) {
    const a = p.store.getAttempt(r.run_id, n)!;
    const settings = JSON.parse(a.argv[a.argv.indexOf("--settings") + 1]!);
    assert.deepEqual(settings.sandbox.filesystem.allowWrite, [real, "/tmp", gitdir,
      join(common, "objects"), join(common, "refs", "heads"), join(common, "refs", "remotes"), join(common, "logs", "refs")], `attempt ${n}`);
    assert.deepEqual(settings.sandbox.filesystem.denyWrite, [p.runsDir,
      join(common, "refs", "heads", "main"), join(common, "refs", "heads", "main.lock"),
      join(common, "logs", "refs", "heads", "main"), join(common, "config"),
      join(common, "hooks"), join(common, "HEAD"), join(common, "index"), join(common, "info")], `attempt ${n}`);
    assert.deepEqual(JSON.parse(p.store.getRun(r.run_id)!.tags.queue_worktrees!), [real]);
  }
});

test("merge-queue retries prune removed owner worktrees from the Claude allowlist", async () => {
  const p = makeProject();
  const removedDir = queueOwner(p.root);
  const survivorDir = join(p.root, ".maestro", "worktrees", "owner-b");
  execFileSync("git", ["-C", p.root, "worktree", "add", "-q", "-b", "owner-b", survivorDir]);
  const removed = realpathSync(removedDir);
  const survivor = realpathSync(survivorDir);
  const ctx = p.ctx();
  const id = runIdOf(await dispatch(ctx, { role: "merge-queue", brief: "drain", cwd: p.root,
    detach: true, queueWorktrees: [removed, survivor] }));
  execFileSync("git", ["-C", p.root, "worktree", "remove", "--force", removedDir]);
  execFileSync("git", ["-C", p.root, "branch", "-D", "owner-a"]);

  const run = p.store.getRun(id)!;
  assert.deepEqual(queueWorktreesOf(run, p.root), [survivor]);
  const role = ctx.cfg.roles["merge-queue"]!;
  const retry = buildAttempt(ctx, run, 2, { tier: ctx.cfg.tiers.find(t => t.runtime === "claude")!, model: "claude-sonnet-5" },
    role, "retry", undefined, undefined, undefined, undefined, queueWorktreesOf(run, p.root));
  assert.equal(retry.runtime, "claude");
  assert.deepEqual(retry.argv.flatMap((arg, i) => arg === "--add-dir" ? [retry.argv[i + 1]] : []), [survivor]);
  const settings = JSON.parse(retry.argv[retry.argv.indexOf("--settings") + 1]!);
  assert.ok(settings.permissions.allow.includes(`Read(//${survivor.replace(/^\/+/, "")}/**)`));
  assert.ok(settings.permissions.allow.includes(`Bash(git -C ${survivor}:*)`));
  assert.ok(!settings.permissions.allow.some((rule: string) => rule.includes(removed)));
  assert.deepEqual(settings.sandbox.filesystem.allowWrite[0], survivor);
  assert.ok(!settings.sandbox.filesystem.allowWrite.includes(removed));

  const escaping = join(p.root, ".maestro", "worktrees", "escape");
  symlinkSync(p.binDir, escaping);
  assert.throws(() => resolveQueueGitPaths(p.root, [escaping]), UsageError);
});

test("merge-queue retry fails closed on a malformed queue_worktrees tag, never widening allowWrite", async () => {
  const p = makeProject();
  const ownerDir = queueOwner(p.root);
  p.bin("claude", { stdout: fixture("claude", "success"), byArgs: { "claude-sonnet-5": { stdout: fixture("claude", "model_unavailable"), status: 1 } } });
  const outside = p.binDir; // real, but not under .maestro/worktrees/

  for (const bad of [JSON.stringify([outside]), JSON.stringify("not-an-array"), "{not valid json"]) {
    const ctx = p.ctx();
    const id = runIdOf(await dispatch(ctx, { role: "merge-queue", brief: "drain", cwd: p.root, detach: true, queueWorktrees: [ownerDir] }));
    assert.ok(p.store.casRun(id, {}, { tags: { queue_worktrees: bad } }), bad);
    const r = (await wait(ctx, [id])).reports[0] as Report;
    assert.equal(r.run_id, id, bad);
    assert.equal(r.status, "error", bad);
    assert.equal(r.attempts.length, 1, bad);
    assert.equal(r.attempts[0]?.outcome, "model_unavailable", bad);
  }
  const ctx = p.ctx();
  const id = runIdOf(await dispatch(ctx, { role: "merge-queue", brief: "drain", cwd: p.root,
    detach: true, queueWorktrees: [ownerDir] }));
  const tags = p.store.getRun(id)!.tags;
  assert.ok(p.store.casRun(id, {}, { tags: { ...tags, queue_git_paths: "[]" } }));
  const r = (await wait(ctx, [id])).reports[0] as Report;
  assert.equal(r.status, "error");
  assert.equal(r.attempts.length, 1);
});

test("queue owner validation rejects detached HEAD, an external gitdir, and symlinked .git", async () => {
  for (const alteration of ["detached", "external", "symlink"] as const) {
    const p = makeProject();
    const owner = queueOwner(p.root);
    const dotgit = join(owner, ".git");
    if (alteration === "detached") execFileSync("git", ["-C", owner, "checkout", "--detach", "-q"]);
    if (alteration === "external") writeFileSync(dotgit, `gitdir: ${p.binDir}\n`);
    if (alteration === "symlink") {
      const contents = readFileSync(dotgit, "utf8");
      writeFileSync(join(p.root, "gitlink"), contents);
      unlinkSync(dotgit);
      symlinkSync(join(p.root, "gitlink"), dotgit);
    }
    await assert.rejects(() => dispatch(p.ctx(), { role: "merge-queue", brief: "drain", cwd: p.root,
      detach: true, queueWorktrees: [owner] }), UsageError, alteration);
  }
});

test("queue owner validation rejects a worktree HEAD on the default branch", async () => {
  const p = makeProject();
  const owner = queueOwner(p.root);
  const gitdir = realpathSync(join(p.root, ".git", "worktrees", "owner-a"));
  writeFileSync(join(gitdir, "HEAD"), "ref: refs/heads/main\n");
  assert.throws(() => resolveQueueGitPaths(p.root, [owner]), UsageError);
  await assert.rejects(() => dispatch(p.ctx(), { role: "merge-queue", brief: "drain", cwd: p.root,
    detach: true, queueWorktrees: [owner] }), UsageError);
});

test("dispatch rejects queueWorktrees for a non-queue role", async () => {
  const p = makeProject();
  await assert.rejects(
    () => dispatch(p.ctx(), { role: "explorer", brief: "b", cwd: p.root, detach: true, queueWorktrees: [p.root] }),
    UsageError,
  );
});

test("S19: model unavailable at the top of the ladder ends in error", async () => {
  const p = makeProject();
  p.bin("claude", { stdout: fixture("claude", "model_unavailable"), status: 1 });
  const ctx = p.ctx();
  const r = (await dispatch(ctx, { role: "top", brief: "b", cwd: p.root, detach: false })) as Report;
  assert.equal(r.status, "error");
  assert.equal(r.attempts.length, 1);
  assert.match(r.result, /issue with the selected model/);
});

test("S20: context exceeded reruns on the first rung above with more context", async () => {
  const p = makeProject();
  const tooLong = JSON.stringify({ type: "result", is_error: true, result: "Prompt is too long", session_id: "s1" }) + "\n";
  p.bin("claude", { stdout: fixture("claude", "success"), byArgs: { "claude-sonnet-5": { stdout: tooLong, status: 1 } } });
  const ctx = p.ctx();
  const r = (await dispatch(ctx, { role: "ts-writer", brief: "b", cwd: p.root, detach: false })) as Report;
  assert.equal(r.status, "done");
  assert.deepEqual(r.attempts.map((a) => [a.tier, a.outcome]), [["sonnet", "context_exceeded"], ["opus", "done"]]);
  assert.equal(r.fell_back_reason, "context");
});

test("S22: a recorded but unhosted attempt is hosted exactly once by the next waits", async () => {
  const p = makeProject();
  p.bin("opencode", {
    stdout: fixture("opencode", "success"),
    byArgs: { "-m opencode/big-pickle": { stdout: fixture("opencode", "model_unavailable"), status: 1 } },
  });
  const mux = countingMux(noneMux({ runsDir: p.runsDir, store: p.store }));
  const ctx = p.ctx({ mux });
  const id = runIdOf(await dispatch(ctx, { role: "explorer", brief: "b", cwd: p.root, detach: true }));
  await until(() => p.store.getAttempt(id, 1)?.exit_code !== undefined);
  // The controller "died" after recording attempt 2 and before hosting it.
  const run = p.store.getRun(id)!;
  const tier = ctx.cfg.tiers.find((t) => t.name === "free-cloud")!;
  const a2 = buildAttempt(ctx, run, 2, { tier, model: "opencode/nemotron-free" }, ctx.cfg.roles.explorer!, "b", "model_unavailable");
  assert.equal(a2.launched_at, undefined);
  p.store.insertAttempt(a2);
  const [w1, w2] = await Promise.all([wait(ctx, [id]), wait(ctx, [id])]);
  assert.deepEqual(w1, w2);
  assert.deepEqual(mux.hosts, [`${id}/1`, `${id}/2`]);
  assert.equal(p.store.attempts(id).length, 2);
  assert.equal((w1.reports[0] as Report).status, "done");
});

test("S39: waiting twice gives one conclusion; a late exit changes nothing; a stored report is concluded", async () => {
  const p = makeProject();
  const ctx = p.ctx();
  const id = runIdOf(await dispatch(ctx, { role: "explorer", brief: "b", cwd: p.root, detach: true }));
  const r1 = (await wait(ctx, [id])).reports[0];
  const concludedAt = p.store.getRun(id)!.concluded_at;
  assert.equal(typeof concludedAt, "number");
  p.store.casAttempt(id, 1, {}, { exit_code: 9, ended_at: Date.now() + 1000 });
  const r2 = (await wait(ctx, [id])).reports[0];
  assert.deepEqual(r2, r1);
  assert.equal(p.store.getRun(id)!.concluded_at, concludedAt);

  // A run with a stored report but no conclusion (a controller killed in between).
  const stored = { ...(r1 as Report), run_id: "20260101T000000-explorer-abcdef" };
  p.store.insertRun({ ...p.store.getRun(id)!, id: stored.run_id, concluded_at: undefined, report: stored, status: "done" });
  const r3 = (await wait(ctx, [stored.run_id])).reports[0];
  assert.deepEqual(r3, stored);
  assert.equal(typeof p.store.getRun(stored.run_id)!.concluded_at, "number");
});

test("S53 (none): a runner gone mid-run makes wait stop the worker's group and report 'pane closed'", async () => {
  const p = makeProject();
  p.bin("opencode", { sleep: "forever" });
  const ctx = p.ctx();
  const id = runIdOf(await dispatch(ctx, { role: "explorer", brief: "b", cwd: p.root, detach: true }));
  const a = await until(() => {
    const cur = p.store.getAttempt(id, 1);
    return cur?.pid !== undefined && cur;
  });
  process.kill((a.pane_ref as { pid: number }).pid, "SIGKILL"); // the runner dies without recording an exit
  const r = (await wait(ctx, [id])).reports[0] as Report;
  assert.equal(r.status, "error");
  assert.equal(r.result, "killed: pane closed");
  const gone = (pid: number) => {
    try { process.kill(pid, 0); return false; } catch { return true; }
  };
  await until(() => gone(a.pid!));
});

test("S71: the pane is labelled role@tier: label", async () => {
  const p = makeProject();
  const mux = inertMux(true);
  const ctx = p.ctx({ mux });
  await dispatch(ctx, { role: "ts-writer", tier: "sonnet", brief: "b", cwd: p.root, label: "fix the thing", detach: true });
  assert.equal(mux.hosts.length, 1);
  assert.equal(mux.hosts[0]!.label, "ts-writer@sonnet: fix the thing");
});

test("S45: no pid 60 s after launch (fake clock) is never_started", async () => {
  const p = makeProject();
  const clock = fakeClock();
  const mux = inertMux(true);
  const ctx = p.ctx({ mux, now: clock.now });
  const id = runIdOf(await dispatch(ctx, { role: "explorer", brief: "b", cwd: p.root, detach: true }));
  assert.equal(mux.hosts.length, 1);
  assert.deepEqual(await wait(ctx, [id], 0), { reports: [], pending: [id], questions: [], tasks: [] });
  clock.advance(59_000);
  assert.deepEqual(await wait(ctx, [id], 0), { reports: [], pending: [id], questions: [], tasks: [] });
  clock.advance(2_000);
  const r = (await wait(ctx, [id], 0)).reports[0] as Report;
  assert.equal(r.status, "never_started");
  assert.equal(r.result, "worker never started");
  assert.equal(p.store.getAttempt(id, 1)!.stop_reason, "never started");
});

test("S44: no pid and the pane is gone is never_started at once", async () => {
  const p = makeProject();
  const ctx = p.ctx({ mux: inertMux(false), now: fakeClock().now });
  const id = runIdOf(await dispatch(ctx, { role: "explorer", brief: "b", cwd: p.root, detach: true }));
  const r = (await wait(ctx, [id], 0)).reports[0] as Report;
  assert.equal(r.status, "never_started");
});

test("F8 host failure captures and attributes the real failure-time reading", async () => {
  for (const reading of [10, 0]) {
    const p = makeProject();
    const inner = inertMux(true);
    const mux: Multiplexer = { ...inner, async host() { throw new Error("fake host failure"); } };
    const ctx = p.ctx({ mux, hostProbe: { load1: () => reading, cores: () => 2 } });
    await assert.rejects(() => dispatch(ctx, { role: "explorer", brief: "b", cwd: p.root, detach: true }), /run_id:/);
    const run = p.store.listRuns({})[0]!;
    const attempt = p.store.getAttempt(run.id, 1)!;
    const report = (await wait(ctx, [run.id], 0, { tasks: false })).reports[0] as Report;
    const verdict = report.load_failure!;
    assert.equal(attempt.stop_reason?.startsWith("host failed:"), true);
    assert.equal(typeof attempt.failure_at, "number");
    assert.equal(verdict.failureAt, attempt.failure_at);
    assert.equal(verdict.reason, reading > (attempt.load_threshold ?? 0) ? "above_threshold" : "below_threshold");
    assert.equal(verdict.attributable, reading > (attempt.load_threshold ?? 0));
    if (verdict.attributable) {
      assert.equal(verdict.matchingReading?.at, verdict.failureAt);
      assert.equal(verdict.matchingReading?.load1, reading);
    }
  }
});

test("F8 never_started captures and attributes the real startup failure reading", async () => {
  const p = makeProject();
  const clock = fakeClock();
  const ctx = p.ctx({ mux: inertMux(false), now: clock.now, hostProbe: { load1: () => 10, cores: () => 2 } });
  const id = runIdOf(await dispatch(ctx, { role: "explorer", brief: "b", cwd: p.root, detach: true }));
  assert.equal(p.store.getAttempt(id, 1)!.pid, undefined);
  const report = (await wait(ctx, [id], 0, { tasks: false })).reports[0] as Report;
  const verdict = report.load_failure!;
  const attempt = p.store.getAttempt(id, 1)!;
  assert.equal(report.status, "never_started");
  assert.equal(attempt.stop_reason, "never started");
  assert.equal(typeof attempt.failure_at, "number");
  assert.equal(verdict.reason, "above_threshold");
  assert.equal(verdict.attributable, true);
  assert.equal(typeof verdict.failureAt, "number");
  assert.equal(verdict.failureAt, attempt.failure_at);
  assert.equal(verdict.matchingReading?.at, verdict.failureAt);
  assert.equal(verdict.matchingReading?.load1, 10);
});

test("a real `_run` on mux none spawns the worker and concludes done even with an invalid config.yml on disk", async () => {
  const p = makeProject();
  const ctx = p.ctx({ self: [process.execPath, MAIN] });
  writeFileSync(join(p.root, ".maestro", "config.yml"), CONFIG + "\nunknown_top_level_key: true\n");
  const id = runIdOf(await dispatch(ctx, { role: "ts-writer", brief: "b", cwd: p.root, detach: true }));
  const report = (await wait(ctx, [id])).reports[0] as Report;
  assert.equal(report.status, "done");
});

test("a real `_run` on herdr spawns the worker and concludes done even with an invalid config.yml on disk", async () => {
  const p = makeProject();
  const fake = fakeHerdr(join(p.root, "herdrbin"));
  const env = { ...p.ctx().env, PATH: `${dirname(fake.bin)}:${p.ctx().env.PATH}` };
  const mux = herdrMux({ env, store: p.store, runsDir: p.runsDir, bin: fake.bin });
  const ctx = p.ctx({ mux, env, self: [process.execPath, MAIN] });
  writeFileSync(join(p.root, ".maestro", "config.yml"), CONFIG + "\nunknown_top_level_key: true\n");
  const id = runIdOf(await dispatch(ctx, { role: "ts-writer", brief: "b", cwd: p.root, detach: true }));
  const report = (await wait(ctx, [id])).reports[0] as Report;
  assert.equal(report.status, "done");
});

test("a never_started result surfaces the runner's own last words from its view.log", () => {
  const dir = makeProject().runsDir;
  const run = {
    id: "r", role: "x", requested_tier: "t", label: "", tags: {}, brief_path: "b", checkout: dir, cwd: dir,
    timeout_s: 1, deadline_at: 1, created_at: 0, status: "running" as const,
  };
  const a = {
    run_id: "r", n: 1, tier: "t", runtime: "claude", model: "m", argv: [], env: {}, mux: "none",
    log_path: join(dir, "r.1.jsonl"), stop_reason: NEVER_STARTED,
  };
  const parse = () => ({ isError: false, result: "", tokens: { input: 0, output: 0, cache_read: 0, cache_write: 0 } });
  assert.equal(buildReport(run, [a], parse, dir, 0).result, "worker never started");
  writeFileSync(join(dir, "r.1.view.log"), "\nmaestro: something broke\n");
  assert.equal(buildReport(run, [a], parse, dir, 0).result, "worker never started: maestro: something broke");
});

test("S24: the report has exactly the spec's keys, in order", async () => {
  assert.deepEqual(REPORT_KEYS, [
    "run_id", "status", "role", "requested_tier", "tier", "runtime", "model", "fell_back", "fell_back_reason",
    "tier_reason", "session_id", "result", "tokens", "cost_usd", "duration_s", "lease_wait_s", "attempts", "log", "inbox", "worktree",
    "cohort", "cohort_identity", "load_failure",
  ]);
  const p = makeProject();
  const ctx = p.ctx();
  const r = (await dispatch(ctx, { role: "ts-writer", brief: "b", cwd: p.root, detach: false })) as Report;
  assert.deepEqual(Object.keys(r), REPORT_KEYS.filter((key) => key !== "cohort" && key !== "cohort_identity" && key !== "load_failure"));
  assert.deepEqual(Object.keys(r.tokens), ["input", "output", "cache_read", "cache_write"]);
  assert.deepEqual(Object.keys(r.attempts[0]!), ["n", "tier", "model", "outcome", "reason"]);
  assert.equal(r.requested_tier, "sonnet");
  assert.equal(r.fell_back, false);
  assert.equal(r.fell_back_reason, null);
  assert.equal(r.tier_reason, "role default");
  assert.equal(typeof r.session_id, "string");
  assert.equal(typeof r.cost_usd, "number");
  assert.ok(r.cost_usd! > 0);
  assert.equal(typeof r.duration_s, "number");
  assert.equal(r.worktree, null);
});

test("pooled dispatch reports tier_reason and respects review runtime tags", async () => {
  const config = CONFIG.replace("roles:\n", "weights:\n  heavy: [luna, sonnet]\nroles:\n  reviewer:\n    description: Reviews code.\n    access: read\n    weight: heavy\n    prompt: Review.\n");
  const p = makeProject(config);
  const ctx = p.ctx();
  const original = (await dispatch(ctx, { role: "explorer", tier: "luna", brief: "work", cwd: p.root, detach: false })) as Report;
  const review = (await dispatch(ctx, { role: "reviewer", tags: { reviews: original.run_id }, brief: "review", cwd: p.root, detach: false })) as Report;
  assert.equal(original.runtime, "codex");
  assert.equal(review.runtime, "claude");
  assert.match(review.tier_reason!, /^rotation heavy:/);
  assert.match(review.tier_reason!, /other runtime than codex/);
});

test("unknown review target is reported while dispatch still succeeds", async () => {
  const config = CONFIG.replace("roles:\n", "weights:\n  heavy: [luna, sonnet]\nroles:\n  reviewer:\n    description: Reviews code.\n    access: read\n    weight: heavy\n    prompt: Review.\n");
  const p = makeProject(config);
  const report = (await dispatch(p.ctx(), { role: "reviewer", tags: { reviews: "missing-run" }, brief: "review", cwd: p.root, detach: false })) as Report;
  assert.match(report.tier_reason!, /review target missing-run not found/);
});

test("explicit tier reports requested as its tier reason", async () => {
  const p = makeProject();
  const report = (await dispatch(p.ctx(), { role: "explorer", tier: "luna", brief: "b", cwd: p.root, detach: false })) as Report;
  assert.equal(report.tier_reason, "requested");
});

test("pooled fallback preserves the starting tier as requested_tier", async () => {
  const config = CONFIG.replace("roles:\n", "weights:\n  heavy: [free-cloud]\nroles:\n  reviewer:\n    description: Reviews code.\n    access: read\n    weight: heavy\n    prompt: Review.\n");
  const p = makeProject(config);
  const probe = { ...upProbe, onPath: (bin: string) => bin !== "opencode" };
  const report = (await dispatch(p.ctx({ probe }), { role: "reviewer", brief: "review", cwd: p.root, detach: false })) as Report;
  assert.equal(report.requested_tier, "free-cloud");
  assert.equal(report.tier, "luna");
  assert.equal(report.fell_back, true);
});

test("review target with no attempts dispatches without a review preference note", async () => {
  const config = CONFIG.replace("roles:\n", "weights:\n  heavy: [luna, sonnet]\nroles:\n  reviewer:\n    description: Reviews code.\n    access: read\n    weight: heavy\n    prompt: Review.\n");
  const p = makeProject(config);
  p.store.insertRun({
    id: "empty-review-target", role: "explorer", requested_tier: "luna", label: "", tags: {}, brief_path: "b",
    checkout: p.root, cwd: p.root, timeout_s: 60, deadline_at: Date.now() + 60_000, created_at: Date.now(), status: "running",
  });
  const report = (await dispatch(p.ctx(), { role: "reviewer", tags: { reviews: "empty-review-target" }, brief: "review", cwd: p.root, detach: false })) as Report;
  assert.equal(report.runtime, "codex");
  assert.doesNotMatch(report.tier_reason!, /other runtime than/);
});

test("buildReport shows pending and finished kept worktree states", () => {
  const run = {
    id: "r", role: "x", requested_tier: "t", label: "", tags: {}, brief_path: "b", checkout: "/c", cwd: "/c",
    timeout_s: 1, deadline_at: 1, created_at: 0, status: "running" as const,
  };
  const a = { run_id: "r", n: 1, tier: "t", runtime: "claude", model: "m", argv: [], env: {}, mux: "none", log_path: "/c/x.jsonl" };
  const parse = () => ({ isError: false, result: "ok", tokens: { input: 0, output: 0, cache_read: 0, cache_write: 0 } });
  const worktree = { path: "/c/.maestro/worktrees/r", branch: "maestro/r", base: "abc", links: [], mux: "none" as const, ref: null };
  assert.equal(buildReport(run, [a], parse, "/c", 0).worktree, null);
  assert.equal(buildReport(run, [a], parse, "/c", 0).tier_reason, null);
  assert.deepEqual(buildReport({ ...run, worktree }, [a], parse, "/c", 0).worktree, {
    branch: "maestro/r", base: "abc", commit: null, removed: false, pending: true,
  });
  assert.deepEqual(buildReport({ ...run, worktree: { ...worktree, finished: {
    commit: "def", removed: false, kept_reason: "cleanup failed",
  } } }, [a], parse, "/c", 0).worktree, {
    branch: "maestro/r", base: "abc", commit: "def", removed: false,
    kept_reason: "cleanup failed", path: "/c/.maestro/worktrees/r",
  });
  assert.deepEqual(buildReport({ ...run, worktree: { ...worktree, finished: {
    commit: null, removed: true,
  } } }, [a], parse, "/c", 0).worktree, {
    branch: "maestro/r", base: "abc", commit: null, removed: true,
  });
});

test("S15: a pre-launch fallback is reported with the requested tier and reason", async () => {
  const p = makeProject();
  const probe = { ...upProbe, onPath: (b: string) => b !== "opencode" };
  const r = (await dispatch(p.ctx({ probe }), { role: "explorer", brief: "b", cwd: p.root, detach: false })) as Report;
  assert.equal(r.requested_tier, "free-cloud");
  assert.equal(r.tier, "luna");
  assert.equal(r.fell_back, true);
  assert.equal(r.fell_back_reason, "unreachable");
});

test("S26: a brief over 100 KB is passed by file", async () => {
  const p = makeProject();
  const ctx = p.ctx();
  const brief = "x".repeat(100_001);
  const r = (await dispatch(ctx, { role: "ts-writer", brief, cwd: p.root, detach: false })) as Report;
  assert.equal(r.status, "done");
  const briefPath = join(p.runsDir, `${r.run_id}.brief.md`);
  assert.equal(readFileSync(briefPath, "utf8"), brief);
  const [call] = p.calls("claude");
  assert.equal(call!.stdin, `Read your brief from ${briefPath}.`);
  assert.ok(!call!.argv.some((a) => a.includes(brief)));
});

test("a brief of exactly 100,000 bytes goes on stdin", async () => {
  const p = makeProject();
  const brief = "y".repeat(100_000);
  await dispatch(p.ctx(), { role: "ts-writer", brief, cwd: p.root, detach: false });
  assert.equal(p.calls("claude")[0]!.stdin, brief);
});

test("S27: an unknown id gives 'unknown run'", async () => {
  const p = makeProject();
  assert.deepEqual(await wait(p.ctx(), ["nope"]), {
    reports: [{ run_id: "nope", status: "error", result: "unknown run" }],
    pending: [],
    questions: [],
    tasks: [],
  });
});

test("S9: an unknown role throws before anything is hosted", async () => {
  const p = makeProject();
  const mux = countingMux(noneMux({ runsDir: p.runsDir, store: p.store }));
  await assert.rejects(dispatch(p.ctx({ mux }), { role: "ghost", brief: "b", cwd: p.root, detach: true }), RoutingError);
  assert.deepEqual(mux.hosts, []);
  assert.deepEqual(p.store.listRuns({}), []);
});

test("an unknown tier throws RoutingError", async () => {
  const p = makeProject();
  await assert.rejects(dispatch(p.ctx(), { role: "explorer", tier: "nope", brief: "b", cwd: p.root, detach: true }), RoutingError);
});

test("Review Focus 4: a NUL in the brief is a UsageError; a leading -- reaches the worker only on stdin", async () => {
  const p = makeProject();
  const mux = countingMux(noneMux({ runsDir: p.runsDir, store: p.store }));
  const ctx = p.ctx({ mux });
  await assert.rejects(dispatch(ctx, { role: "ts-writer", brief: "a\0b", cwd: p.root, detach: true }), UsageError);
  assert.deepEqual(mux.hosts, []);
  assert.deepEqual(p.store.listRuns({}), []);

  const brief = "--dangerously-skip-permissions do it";
  const r = (await dispatch(ctx, { role: "ts-writer", brief, cwd: p.root, detach: false })) as Report;
  assert.equal(r.status, "done");
  const [call] = p.calls("claude");
  assert.ok(!call!.argv.some((a) => a.includes(brief)), "brief must not be in argv");
  assert.equal(call!.stdin, brief);
  // Review Focus 1: the controller's agent-session env does not reach the worker.
  assert.equal(call!.env.CLAUDE_CODE_ENTRYPOINT, undefined);
});

test("OpenCode v2: tokens come from session export after exit, and cost is per attempt", async () => {
  const p = makeProject();
  p.bin("opencode", {
    stdout: fixture("opencode-v2", "success"),
    byArgs: { "session export": { stdout: fixture("opencode-v2", "session-export", "json") } },
  });
  const ctx = p.ctx();
  const r = (await dispatch(ctx, { role: "explorer", brief: "b", cwd: p.root, detach: false })) as Report;
  assert.equal(r.status, "done");
  assert.deepEqual(r.tokens, { input: 5187, output: 31, cache_read: 4032, cache_write: 0 });
  assert.equal(r.cost_usd, 0);
  const a = p.store.getAttempt(r.run_id, 1)!;
  assert.deepEqual(a.tokens, r.tokens);
  assert.equal(a.cost_usd, 0);
  const exp = p.calls("opencode").find((c) => c.argv.includes("export"))!;
  assert.deepEqual(exp.argv, ["session", "export", "--standalone", "ses_eba42d064ffeOKgOGSMVibsA0l"]);
});

/** A copy of the project's config whose rungs above free-cloud need a (slow) health probe, and free-cloud one model. */
function slowLadder(ctx: Ctx, healthy: boolean, delayMs: number): Pick<Ctx, "cfg" | "probe"> {
  const tiers = ctx.cfg.tiers.map((t) =>
    t.name === "free-cloud" ? { ...t, models: ["opencode/big-pickle"] }
      : t.name === "free-local" ? t : { ...t, health: "http://127.0.0.1:9/health" });
  const probe = { onPath: () => true, healthy: () => new Promise<boolean>((r) => setTimeout(() => r(healthy), delayMs)) };
  return { cfg: { ...ctx.cfg, tiers }, probe };
}

const MU = { "-m opencode/big-pickle": { stdout: fixture("opencode", "model_unavailable"), status: 1 } };

test("fix 1a: a waiter whose rerun lookup failed does not conclude over another waiter's rerun", async () => {
  const p = makeProject();
  // Attempt 2 runs for 1.5 s, so it is still running when B finishes looking (4 rungs x 100 ms).
  p.bin("opencode", {
    stdout: fixture("opencode", "success"),
    byArgs: { ...MU, "-m opencode/nemotron-free": { stdout: fixture("opencode", "success"), sleep: 1500 } },
  });
  const mux = countingMux(noneMux({ runsDir: p.runsDir, store: p.store }));
  const ctxA = p.ctx({ mux });
  const ctxB = p.ctx({ mux, ...slowLadder(ctxA, false, 100) }); // B's after() finds nothing, slowly
  const id = runIdOf(await dispatch(ctxA, { role: "explorer", brief: "b", cwd: p.root, detach: true }));
  await until(() => p.store.getAttempt(id, 1)?.exit_code !== undefined);
  const b = wait(ctxB, [id]);
  await new Promise((r) => setTimeout(r, 100)); // B is inside after()
  const a = wait(ctxA, [id]); // A records and hosts attempt 2 meanwhile
  const [ra, rb] = await Promise.all([a, b]);
  assert.deepEqual(ra, rb);
  const r = ra.reports[0] as Report;
  assert.equal(r.status, "done");
  assert.deepEqual(r.attempts.map((x) => x.outcome), ["model_unavailable", "done"]);
  assert.deepEqual(mux.hosts, [`${id}/1`, `${id}/2`]);
});

test("fix 1b: hostAttempt does not host an attempt of a concluded run", async () => {
  const p = makeProject();
  const mux = countingMux(noneMux({ runsDir: p.runsDir, store: p.store }));
  const ctx = p.ctx({ mux });
  const r = (await dispatch(ctx, { role: "explorer", brief: "b", cwd: p.root, detach: false })) as Report;
  const run = p.store.getRun(r.run_id)!;
  const tier = ctx.cfg.tiers.find((t) => t.name === "free-cloud")!;
  const a2 = buildAttempt(ctx, run, 2, { tier, model: "opencode/nemotron-free" }, ctx.cfg.roles.explorer!, "b");
  p.store.insertAttempt(a2);
  await hostAttempt(ctx, run, a2);
  assert.deepEqual(mux.hosts, [`${r.run_id}/1`]);
  assert.equal(p.store.getAttempt(r.run_id, 2)!.launched_at, undefined);
});

test("stop ruling: a stop on an earlier attempt keeps a recorded rerun from being hosted", async () => {
  const p = makeProject();
  p.bin("opencode", { stdout: fixture("opencode", "success"), byArgs: MU });
  const mux = countingMux(noneMux({ runsDir: p.runsDir, store: p.store }));
  const ctx = p.ctx({ mux });
  const id = runIdOf(await dispatch(ctx, { role: "explorer", brief: "b", cwd: p.root, detach: true }));
  await until(() => p.store.getAttempt(id, 1)?.exit_code !== undefined);
  const run = p.store.getRun(id)!;
  const tier = ctx.cfg.tiers.find((t) => t.name === "free-cloud")!;
  p.store.insertAttempt(buildAttempt(ctx, run, 2, { tier, model: "opencode/nemotron-free" }, ctx.cfg.roles.explorer!, "b", "model_unavailable"));
  p.store.casAttempt(id, 1, {}, { stop_requested_at: Date.now(), stop_reason: "stop: tests flaky" }); // the stop lands now
  const r = (await wait(ctx, [id])).reports[0] as Report;
  assert.deepEqual(mux.hosts, [`${id}/1`]);
  assert.equal(r.status, "stopped");
  assert.equal(r.result, "killed: tests flaky");
  assert.equal(r.attempts[1]!.outcome, "stopped");
});

test("stop ruling: a stop landing while the rerun is being chosen wins", async () => {
  const p = makeProject();
  p.bin("opencode", { stdout: fixture("opencode", "success"), byArgs: MU });
  const mux = countingMux(noneMux({ runsDir: p.runsDir, store: p.store }));
  const base = p.ctx({ mux });
  const ctx = p.ctx({ mux, ...slowLadder(base, true, 400) }); // after() climbs to luna, slowly
  const id = runIdOf(await dispatch(ctx, { role: "explorer", brief: "b", cwd: p.root, detach: true }));
  await until(() => p.store.getAttempt(id, 1)?.exit_code !== undefined);
  const w = wait(ctx, [id]);
  await new Promise((r) => setTimeout(r, 100));
  p.store.casAttempt(id, 1, {}, { stop_requested_at: Date.now(), stop_reason: "stop: pane closed" }); // user text, not the mux reason
  const r = (await w).reports[0] as Report;
  assert.equal(p.store.attempts(id).length, 1);
  assert.deepEqual(mux.hosts, [`${id}/1`]);
  assert.equal(r.status, "stopped");
});

test("Important 2: hostAttempt hosts an attempt on its own recorded mux, not ctx.mux", async () => {
  const p = makeProject();
  const throwing: Multiplexer = {
    name: "cmux",
    host: async () => { throw new Error("ctx.mux must not be used when the attempt's own mux differs"); },
    alive: async () => true,
    close: async () => "gone",
    label: async () => {},
  };
  const ctx = p.ctx({ mux: throwing });
  const run = {
    id: "20260101T000000-explorer-aaaaaa", role: "explorer", requested_tier: "free-cloud", label: "", tags: {},
    brief_path: join(p.runsDir, "x.brief.md"), checkout: p.root, cwd: p.root, timeout_s: 60,
    deadline_at: Date.now() + 60_000, created_at: Date.now(), status: "pending" as const,
  };
  const tier = ctx.cfg.tiers.find((t) => t.name === "free-cloud")!;
  const a = buildAttempt(ctx, run, 1, { tier, model: "opencode/big-pickle" }, ctx.cfg.roles.explorer!, "b", undefined, undefined, "none");
  p.store.insertRun(run);
  p.store.insertAttempt(a);
  await hostAttempt(ctx, run, a);
  const hosted = p.store.getAttempt(run.id, 1)!;
  assert.ok(hosted.pane_ref && typeof (hosted.pane_ref as { pid?: number }).pid === "number", "the real 'none' mux hosted it (a NoneRef), not ctx.mux");
  await until(() => p.store.getAttempt(run.id, 1)?.exit_code !== undefined);
});

test("Important 2: wait() checks liveness on the attempt's own mux, not a mismatched ctx.mux", async () => {
  const p = makeProject();
  p.bin("opencode", { sleep: "forever" });
  const id = runIdOf(await dispatch(p.ctx(), { role: "explorer", brief: "b", cwd: p.root, detach: true }));
  const a = await until(() => {
    const cur = p.store.getAttempt(id, 1);
    return cur?.pid !== undefined && cur;
  });
  process.kill((a.pane_ref as { pid: number }).pid, "SIGKILL"); // the runner dies without recording an exit
  // ctx.mux is named "cmux" and always claims alive: if wait() ever consulted it (instead of
  // resolving the attempt's actual "none" mux) a dead runner would never be noticed.
  const alwaysAlive: Multiplexer = {
    name: "cmux", host: async () => { throw new Error("unused"); }, alive: async () => true, close: async () => "gone", label: async () => {},
  };
  const waitCtx = p.ctx({ mux: alwaysAlive });
  const r = (await wait(waitCtx, [id], 5)).reports[0] as Report | undefined;
  assert.ok(r, "the run concluded promptly: the real per-attempt mux noticed the death");
  assert.equal(r!.status, "error");
  assert.match(r!.result, /pane closed/);
});

test("Important 4: a host failure on dispatch's first attempt concludes the run as error and names the run_id", async () => {
  const p = makeProject();
  const failing: Multiplexer = {
    name: "none", host: async () => { throw new Error("boom: pane unavailable"); }, alive: async () => true, close: async () => "gone", label: async () => {},
  };
  const ctx = p.ctx({ mux: failing });
  let runId: string | undefined;
  await assert.rejects(
    dispatch(ctx, { role: "explorer", brief: "b", cwd: p.root, detach: true }),
    (e: Error) => {
      assert.match(e.message, /boom: pane unavailable/);
      const m = e.message.match(/run_id: (\S+)\)/);
      assert.ok(m, `error message should name the run_id: ${e.message}`);
      runId = m![1];
      return true;
    },
  );
  const run = p.store.getRun(runId!)!;
  assert.notEqual(run.concluded_at, undefined, "the run is concluded, not left dangling forever");
  assert.equal(run.status, "error");
  assert.deepEqual(await status(ctx, { active: true }), [], "it no longer shows up as active");
});

test("Task 6: dispatch mints a token into attempt.env and injects the worker MCP server; the report says inbox ok", async () => {
  const p = makeProject();
  const ctx = p.ctx();
  const id = runIdOf(await dispatch(ctx, { role: "explorer", brief: "b", cwd: p.root, detach: true }));
  const a = p.store.getAttempt(id, 1)!;
  const token = a.env.MAESTRO_RUN_TOKEN!;
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.ok(!a.argv.some((x) => x.includes(token)), "the literal token never appears in argv");
  // The token is valid before the run concludes.
  assert.deepEqual(resolveToken(p.store, token), { runId: id, scopes: ["ask", "inbox", "send:controller"], checkout: p.root, kind: "worker" });
  const r = (await wait(ctx, [id])).reports[0] as Report;
  assert.equal(r.status, "done");
  assert.equal(r.inbox, "ok");
});

test("Fix 2: the worker's token stays out of host()'s env; the runner spawns the worker with it from the store", async () => {
  const p = makeProject();
  const mux = inertMux(true);
  const ctx = p.ctx({ mux });
  const id = runIdOf(await dispatch(ctx, { role: "explorer", brief: "b", cwd: p.root, detach: true }));
  const a = p.store.getAttempt(id, 1)!;
  const token = a.env.MAESTRO_RUN_TOKEN!;
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.equal(mux.hosts.length, 1);
  assert.equal(Object.hasOwn(mux.hosts[0]!.env, "MAESTRO_RUN_TOKEN"), false, "host() must not receive the worker's token");
});

test("Fix 2: a host failure's rejection and stop_reason never carry the token, even if the mux echoes its env", async () => {
  const p = makeProject();
  const echoing: Multiplexer = {
    name: "none",
    host: async (o) => { throw new Error(`boom env=${JSON.stringify(o.env)}`); },
    alive: async () => true, close: async () => "gone", label: async () => {},
  };
  const ctx = p.ctx({ mux: echoing });
  let runId: string | undefined;
  let message = "";
  await assert.rejects(
    dispatch(ctx, { role: "explorer", brief: "b", cwd: p.root, detach: true }),
    (e: Error) => {
      message = e.message;
      const m = e.message.match(/run_id: (\S+)\)/);
      assert.ok(m, `error message should name the run_id: ${e.message}`);
      runId = m![1];
      return true;
    },
  );
  const token = p.store.getAttempt(runId!, 1)!.env.MAESTRO_RUN_TOKEN!;
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.equal(message.includes(token), false, "the dispatch rejection must not carry the token");
  assert.equal(p.store.getAttempt(runId!, 1)!.stop_reason?.includes(token), false, "the attempt's stop_reason must not carry the token");
});

test("Task 6: a runtime that leaves no injection evidence reports inbox 'unavailable'", () => {
  const run = {
    id: "r", role: "x", requested_tier: "t", label: "", tags: {}, brief_path: "b", checkout: "/c", cwd: "/c",
    timeout_s: 1, deadline_at: 1, created_at: 0, status: "running" as const,
  };
  const a = {
    run_id: "r", n: 1, tier: "t", runtime: "future-runtime", model: "m", argv: [], env: { MAESTRO_RUN_TOKEN: "tok" },
    mux: "none", log_path: "/c/x.jsonl",
  };
  const r = buildReport(run, [a], () => ({ isError: false, result: "ok", tokens: { input: 0, output: 0, cache_read: 0, cache_write: 0 } }), "/c", 0);
  assert.equal(r.inbox, "unavailable");
});

test("inboxOf detects grok injection from recorded MCP allow rule, not agent-file presence", () => {
  const run = { id: "grok-report", role: "explorer", requested_tier: "grok", label: "", tags: {}, brief_path: "b",
    checkout: "/c", cwd: "/c", timeout_s: 1, deadline_at: 1, created_at: 0, status: "running" as const };
  const attempt = { run_id: run.id, n: 1, tier: "grok", runtime: "grok" as const, model: "grok-4.7",
    argv: ["grok", "--agent", "/nonexistent/agent.md"], env: { MAESTRO_RUN_TOKEN: "token" }, mux: "none" as const, log_path: "/nonexistent/log.jsonl" };
  const parse = () => ({ isError: false, result: "ok", tokens: { input: 0, output: 0, cache_read: 0, cache_write: 0 } });
  assert.equal(buildReport(run, [attempt], parse, "/c", 0).inbox, "unavailable");
  assert.equal(buildReport(run, [{ ...attempt, argv: [...attempt.argv, "--allow", "MCPTool(maestro__inbox)"] }], parse, "/c", 0).inbox, "ok");
});

test("Task 6: resume mints a fresh token", async () => {
  const p = makeProject();
  const ctx = p.ctx();
  const first = (await dispatch(ctx, { role: "explorer", brief: "one", cwd: p.root, detach: false })) as Report;
  const firstToken = p.store.getAttempt(first.run_id, 1)!.env.MAESTRO_RUN_TOKEN;
  const id = runIdOf(await resume(ctx, { runId: first.run_id, brief: "again", detach: true }));
  const secondToken = p.store.getAttempt(id, 1)!.env.MAESTRO_RUN_TOKEN;
  assert.notEqual(secondToken, firstToken);
  // Valid before this (second) run concludes, even though the first run's token is already revoked.
  assert.deepEqual(resolveToken(p.store, secondToken!), { runId: id, scopes: ["ask", "inbox", "send:controller"], checkout: p.root, kind: "worker" });
  const r = (await wait(ctx, [id])).reports[0] as Report;
  assert.equal(r.inbox, "ok");
});

test("Task 6: on conclusion the run's token is revoked and its open question expires", async () => {
  const p = makeProject();
  const ctx = p.ctx();
  const id = runIdOf(await dispatch(ctx, { role: "explorer", brief: "b", cwd: p.root, detach: true }));
  const token = p.store.getAttempt(id, 1)!.env.MAESTRO_RUN_TOKEN!;
  askQuestion(p.store, { kind: "worker", runId: id }, "need help", undefined, Date.now(), p.runsDir);
  // the open question makes `wait` return early, before the attempt has necessarily exited
  const first = await wait(ctx, [id]);
  assert.equal(first.questions.length, 1);
  await until(() => p.store.getAttempt(id, 1)?.exit_code !== undefined);
  await wait(ctx, [id]);
  assert.throws(() => resolveToken(p.store, token), /invalid or revoked token/);
  assert.deepEqual(openQuestions(p.store, [id], Date.now()), []);
});

test("Fix round 1 Important: the stored-report-without-conclusion recovery path also revokes the token and expires open questions", async () => {
  const p = makeProject();
  const ctx = p.ctx();
  // A run with a stored report but no conclusion (a controller killed in between), per the S39 pattern.
  const id = "20260101T000000-explorer-abcdef";
  p.store.insertRun({
    id, role: "explorer", requested_tier: "free-cloud", label: "", tags: {}, brief_path: join(p.runsDir, `${id}.brief.md`),
    checkout: p.root, cwd: p.root, timeout_s: 60, deadline_at: Date.now() + 60_000, created_at: Date.now(),
    status: "done", concluded_at: undefined,
    report: { run_id: id, status: "done", role: "explorer", requested_tier: "free-cloud", tier: "free-cloud", runtime: "opencode",
      model: "opencode/big-pickle", fell_back: false, fell_back_reason: null, session_id: null, result: "ok",
      tokens: { input: 0, output: 0, cache_read: 0, cache_write: 0 }, cost_usd: 0, duration_s: 0, attempts: [], log: "x", inbox: "ok" },
  });
  const token = mintToken(p.store, id, Date.now());
  askQuestion(p.store, { kind: "worker", runId: id }, "need help", undefined, Date.now(), p.runsDir);
  const r = (await wait(ctx, [id])).reports[0] as Report;
  assert.equal(r.run_id, id);
  assert.throws(() => resolveToken(p.store, token), /invalid or revoked token/);
  assert.deepEqual(openQuestions(p.store, [id], Date.now()), []);
});

test("Fix round 2 Important: normal conclusion is atomic — a crash after the concluded_at CAS (inside the tx) commits nothing, and the next wait redoes it all", async () => {
  const p = makeProject();
  const ctx = p.ctx();
  const id = runIdOf(await dispatch(ctx, { role: "explorer", brief: "b", cwd: p.root, detach: true }));
  const token = p.store.getAttempt(id, 1)!.env.MAESTRO_RUN_TOKEN!;
  askQuestion(p.store, { kind: "worker", runId: id }, "need help", undefined, Date.now(), p.runsDir);
  await until(() => p.store.getAttempt(id, 1)?.exit_code !== undefined);
  // A store whose casDelivery throws, simulating a crash during question expiry: the last of the
  // three operations (CAS, token revocation, question expiry) that must commit together or not at all.
  const crashing = { ...p.store, casDelivery: () => { throw new Error("simulated crash"); } };
  await assert.rejects(wait({ ...ctx, store: crashing }, [id]), /simulated crash/);
  // The whole transaction rolled back: nothing committed, even though the CAS ran first.
  assert.equal(p.store.getRun(id)!.concluded_at, undefined);
  assert.deepEqual(resolveToken(p.store, token), { runId: id, scopes: ["ask", "inbox", "send:controller"], checkout: p.root, kind: "worker" });
  assert.equal(openQuestions(p.store, [id], Date.now()).length, 1);
  // The next (uncrashed) wait redoes the whole conclusion, including its cleanup.
  const r = (await wait(ctx, [id])).reports[0] as Report;
  assert.equal(r.status, "done");
  assert.throws(() => resolveToken(p.store, token), /invalid or revoked token/);
  assert.deepEqual(openQuestions(p.store, [id], Date.now()), []);
});

test("Fix round 2 Important: the stored-report-without-conclusion recovery path is also atomic — a crash after the CAS commits nothing", async () => {
  const p = makeProject();
  const ctx = p.ctx();
  const id = "20260101T000000-explorer-abcdef";
  p.store.insertRun({
    id, role: "explorer", requested_tier: "free-cloud", label: "", tags: {}, brief_path: join(p.runsDir, `${id}.brief.md`),
    checkout: p.root, cwd: p.root, timeout_s: 60, deadline_at: Date.now() + 60_000, created_at: Date.now(),
    status: "done", concluded_at: undefined,
    report: { run_id: id, status: "done", role: "explorer", requested_tier: "free-cloud", tier: "free-cloud", runtime: "opencode",
      model: "opencode/big-pickle", fell_back: false, fell_back_reason: null, session_id: null, result: "ok",
      tokens: { input: 0, output: 0, cache_read: 0, cache_write: 0 }, cost_usd: 0, duration_s: 0, attempts: [], log: "x", inbox: "ok" },
  });
  const token = mintToken(p.store, id, Date.now());
  askQuestion(p.store, { kind: "worker", runId: id }, "need help", undefined, Date.now(), p.runsDir);
  const crashing = { ...p.store, casDelivery: () => { throw new Error("simulated crash"); } };
  await assert.rejects(wait({ ...ctx, store: crashing }, [id]), /simulated crash/);
  assert.equal(p.store.getRun(id)!.concluded_at, undefined);
  assert.deepEqual(resolveToken(p.store, token), { runId: id, scopes: ["ask", "inbox", "send:controller"], kind: "worker" });
  assert.equal(openQuestions(p.store, [id], Date.now()).length, 1);
  const r = (await wait(ctx, [id])).reports[0] as Report;
  assert.equal(r.run_id, id);
  assert.throws(() => resolveToken(p.store, token), /invalid or revoked token/);
  assert.deepEqual(openQuestions(p.store, [id], Date.now()), []);
});

test("Task 7: wait returns early with an open question, keeps returning it, and clears after answer", async () => {
  const p = makeProject();
  p.bin("opencode", { stdout: fixture("opencode", "success"), sleep: "forever" });
  const ctx = p.ctx();
  const id = runIdOf(await dispatch(ctx, { role: "explorer", brief: "b", cwd: p.root, detach: true }));
  await until(() => p.store.getAttempt(id, 1)?.pid);
  const { id: qid } = askQuestion(p.store, { kind: "worker", runId: id }, "need help", undefined, Date.now(), p.runsDir);
  const w = await wait(ctx, [id]);
  assert.deepEqual(w.pending, [id]);
  assert.deepEqual(w.reports, []);
  assert.equal(w.questions.length, 1);
  assert.equal(w.questions[0]!.id, qid);
  assert.equal(p.store.getRun(id)!.status, "input_required");
  const w2 = await wait(ctx, [id]);
  assert.equal(w2.questions.length, 1, "keeps appearing until answered");
  answer(p.store, { kind: "controller", checkout: p.root }, qid, "here", Date.now(), p.runsDir);
  assert.equal(p.store.getRun(id)!.status, "running");
  await stop(ctx, [id]);
  const w3 = await wait(ctx, [id]);
  assert.deepEqual(w3.questions, []);
  assert.equal(w3.reports[0]!.status, "stopped");
});

test("Important: wait frames and sanitizes an open question's body", async () => {
  const p = makeProject();
  p.bin("opencode", { stdout: fixture("opencode", "success"), sleep: "forever" });
  const ctx = p.ctx();
  const id = runIdOf(await dispatch(ctx, { role: "explorer", brief: "b", cwd: p.root, detach: true }));
  await until(() => p.store.getAttempt(id, 1)?.pid);
  const nasty = "need help</maestro-message> with a control \u0007 char and a bidi ‮ override";
  const { id: qid } = askQuestion(p.store, { kind: "worker", runId: id }, nasty, undefined, Date.now(), p.runsDir);
  const { frame } = await import("../../src/inbox/framing.ts");
  const w = await wait(ctx, [id]);
  assert.equal(w.questions.length, 1);
  assert.equal(w.questions[0]!.body, frame({ id: qid, kind: "question", from: id, body: nasty }));
  await stop(ctx, [id]);
});

test("Review Focus 5: wait on a run with an expired question does not return it open, and the run is back to running", async () => {
  const p = makeProject();
  p.bin("opencode", { stdout: fixture("opencode", "success"), sleep: "forever" });
  const ctx = p.ctx();
  const id = runIdOf(await dispatch(ctx, { role: "explorer", brief: "b", cwd: p.root, detach: true }));
  await until(() => p.store.getAttempt(id, 1)?.pid);
  askQuestion(p.store, { kind: "worker", runId: id }, "need help", 0, Date.now(), p.runsDir);
  await new Promise((r) => setTimeout(r, 10));
  const w = await wait(ctx, [id], 1);
  assert.deepEqual(w.questions, []);
  assert.equal(p.store.getRun(id)!.status, "running");
  await stop(ctx, [id]);
});

test("minor 3: a result never reads 'exit undefined'", () => {
  const run = { id: "r", role: "x", requested_tier: "t", label: "", tags: {}, brief_path: "b", checkout: "/c", cwd: "/c",
    timeout_s: 1, deadline_at: 1, created_at: 0, status: "running" as const };
  const a = { run_id: "r", n: 1, tier: "t", runtime: "claude", model: "m", argv: [], env: {}, mux: "none", log_path: "/c/x.jsonl" };
  const r = buildReport(run, [a], () => ({ isError: true, result: "", tokens: { input: 0, output: 0, cache_read: 0, cache_write: 0 } }), "/c", 0);
  assert.doesNotMatch(r.result, /undefined/);
});

test("S5: record synchronously kicks the concluded subscription runtime", async () => {
  const p = makeProject(CONFIG + "billing: {claude: {mode: subscription}}\n");
  const id = "20261026T100000-ts-writer-budget";
  const log = join(p.runsDir, "budget-claude.jsonl");
  writeFileSync(log, [
    JSON.stringify({ type: "system", subtype: "init", session_id: "generic-session" }),
    JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "allowed", unifiedWindows: {
      five_hour: { utilization: 0.2, resetsAt: 1_792_632_600 }, seven_day: { utilization: 0.68, resetsAt: 1_792_623_600 },
    } } }),
    JSON.stringify({ type: "result", subtype: "success", result: "ok", session_id: "generic-session", usage: {
      input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0,
    } }),
  ].join("\n") + "\n");
  const now = 1_792_620_000_000;
  p.store.insertRun({ id, role: "ts-writer", requested_tier: "sonnet", label: "", tags: {}, brief_path: "b", checkout: p.root, cwd: p.root,
    timeout_s: 60, deadline_at: now + 1000, created_at: now - 1000, status: "running" });
  p.store.insertAttempt({ run_id: id, n: 1, tier: "sonnet", runtime: "claude", model: "claude-sonnet-5", argv: [], env: {}, mux: "none",
    launched_at: now - 1000, ended_at: now, exit_code: 0, log_path: log });
  const kicks: unknown[][] = [];
  const ctx = Object.assign(p.ctx({ now: () => now }), { budgetRefresh: { kick: (...args: unknown[]) => { kicks.push(args); } } });
  try {
    await wait(ctx, [id]);
    assert.ok(p.store.getAttempt(id, 1)?.tokens, "existing record path parsed the ended attempt");
    assert.deepEqual(kicks, [[ ["claude"], now ]]);
    assert.deepEqual((p.store as any).budget?.snapshots(), []);
    await wait(ctx, [id]);
    assert.deepEqual((p.store as any).budget.snapshots(), []);
  } finally { p.store.close(); }
});

test("S6: concluded Codex attempt captures a snapshot from its launch-date rollout", async () => {
  const p = makeProject(CONFIG + "billing: {codex: {mode: subscription}}\n");
  const id = "20261026T100000-ts-writer-codex-budget";
  const sessionId = "codex-budget-session";
  const launchedAt = Date.UTC(2026, 9, 26, 10);
  const log = join(p.runsDir, "budget-codex.jsonl");
  writeFileSync(log, fixture("codex", "success").replace("01a0def7-433f-73e3-8812-1b823e13be3b", sessionId));
  const codexHome = join(p.root, "codex-home");
  const launched = new Date(launchedAt);
  const dateDir = join(codexHome, "sessions", String(launched.getFullYear()), String(launched.getMonth() + 1).padStart(2, "0"), String(launched.getDate()).padStart(2, "0"));
  mkdirSync(dateDir, { recursive: true });
  const budgetFixture = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "budget", "codex.jsonl");
  writeFileSync(join(dateDir, `rollout-2026-10-26-${sessionId}.jsonl`), readFileSync(budgetFixture));
  p.store.insertRun({ id, role: "ts-writer", requested_tier: "luna", label: "", tags: {}, brief_path: "b", checkout: p.root, cwd: p.root,
    timeout_s: 60, deadline_at: launchedAt + 1000, created_at: launchedAt - 1000, status: "running" });
  p.store.insertAttempt({ run_id: id, n: 1, tier: "luna", runtime: "codex", model: "gpt-6-luna", argv: [], env: {}, mux: "none",
    launched_at: launchedAt, ended_at: launchedAt + 1000, exit_code: 0, log_path: log });
  const ctx = p.ctx({ cfg: { ...p.ctx().cfg, codexHome }, now: () => launchedAt + 1000 });
  try {
    await wait(ctx, [id]);
    assert.deepEqual(p.store.budget.snapshots(), [{ runtime: "codex", source: "cli", at: Date.parse("2026-10-26T10:01:00.000Z"), windows: [
      { name: "5h", usedPct: 0.25, resetsAt: 1_792_632_600_000 }, { name: "7d", usedPct: 0.7, resetsAt: 1_792_623_600_000 },
    ] }]);
  } finally { p.store.close(); }
});

test("budget source failure does not prevent recording a concluded attempt", async () => {
  const p = makeProject(CONFIG + "billing: {codex: {mode: subscription}}\n");
  const id = "20261026T100000-ts-writer-codex-budget-error";
  const sessionId = "codex-budget-error";
  const launchedAt = Date.UTC(2026, 9, 26, 10);
  const log = join(p.runsDir, "budget-codex-error.jsonl");
  writeFileSync(log, fixture("codex", "success").replace("01a0def7-433f-73e3-8812-1b823e13be3b", sessionId));
  p.store.insertRun({ id, role: "ts-writer", requested_tier: "luna", label: "", tags: {}, brief_path: "b", checkout: p.root, cwd: p.root,
    timeout_s: 60, deadline_at: launchedAt + 1000, created_at: launchedAt - 1000, status: "running" });
  p.store.insertAttempt({ run_id: id, n: 1, tier: "luna", runtime: "codex", model: "gpt-6-luna", argv: [], env: {}, mux: "none",
    launched_at: launchedAt, ended_at: launchedAt + 1000, exit_code: 0, log_path: log });
  const store = new Proxy(p.store, {
    get(target, prop, receiver) {
      if (prop === "budget") return new Proxy(target.budget, {
        get(budget, key) {
          if (key === "concludedAttempts") return () => { throw new Error("telemetry unavailable"); };
          const value = Reflect.get(budget, key);
          return typeof value === "function" ? value.bind(budget) : value;
        },
      });
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  try {
    await wait(p.ctx({ store, cfg: { ...p.ctx().cfg, codexHome: p.root }, now: () => launchedAt + 1000 }), [id]);
    assert.ok(p.store.getAttempt(id, 1)?.tokens, "attempt recording continues after capture throws");
    assert.deepEqual(p.store.budget.snapshots(), []);
  } finally { p.store.close(); }
});

test("dispatch uses subscription budget snapshots to choose a higher-rate runtime", async () => {
  const config = CONFIG
    .replace("roles:\n", "weights:\n  heavy: [luna, sonnet]\nroles:\n")
    .replace("default_tier: free-cloud\n    prompt: You explore.", "weight: heavy\n    prompt: You explore.")
    + "billing: {codex: {mode: subscription}, claude: {mode: subscription}}\n";
  const p = makeProject(config);
  const now = Date.now();
  p.store.budget.setSnapshot({ runtime: "codex", source: "cli", at: now, windows: [{ name: "5h", usedPct: 0.9, resetsAt: now + 3_600_000 }] });
  p.store.budget.setSnapshot({ runtime: "claude", source: "cli", at: now, windows: [{ name: "5h", usedPct: 0.1, resetsAt: now + 3_600_000 }] });
  try {
    const ctx = p.ctx({ now: () => now });
    const report = await dispatch(ctx, { role: "explorer", brief: "b", cwd: p.root, detach: false }) as Report;
    assert.equal(report.runtime, "claude");
    assert.match(report.tier_reason!, /budget R:/);
    assert.match((await status(ctx, { ids: [report.run_id] }))[0]!.tier_reason!, /budget R:/);
  } finally { p.store.close(); }
});

test("S5: dispatch picks from its pre-kick snapshot copy and kicks afterward", async () => {
  const config = CONFIG
    .replace("roles:\n", "weights:\n  heavy: [luna, sonnet]\nroles:\n")
    .replace("default_tier: free-cloud\n    prompt: You explore.", "weight: heavy\n    prompt: You explore.")
    + "billing: {codex: {mode: subscription}, claude: {mode: subscription}}\n";
  const p = makeProject(config);
  const now = Date.now();
  const kicks: string[][] = [];
  const ctx = Object.assign(p.ctx({ now: () => now }), { budgetRefresh: { kick: (runtimes: string[]) => {
    kicks.push([...runtimes]);
    p.store.budget.setSnapshot({ runtime: "claude", source: "cli", at: now, windows: [{ name: "5h", usedPct: 0, resetsAt: now + 1000 }] });
  } } });
  try {
    const report = await dispatch(ctx, { role: "explorer", brief: "b", cwd: p.root, detach: false }) as Report;
    assert.equal(report.runtime, "codex", "the just-kicked snapshot must not affect this pick");
    assert.ok(kicks.length === 1 || kicks.length === 2);
    assert.deepEqual(new Set(kicks[0]), new Set(["claude", "codex"]));
    if (kicks[1]) assert.deepEqual(kicks[1], ["codex"]);
    assert.equal(p.store.budget.snapshots().some((snapshot) => snapshot.runtime === "claude"), true);
  } finally { p.store.close(); }
});

// #113
const reviewerOver = (models: string) => CONFIG.replace("roles:\n", `roles:\n  reviewer:\n    description: Reviews code.\n    access: read\n    models: [${models}]\n    prompt: Review.\n`);
const freeCloudDown = (p: ReturnType<typeof makeProject>) => {
  const unavailable = '{"type":"step_start","timestamp":1793029450600,"sessionID":"ses_x","part":{"type":"step-start"}}\n{"type":"error","timestamp":1793029450673,"sessionID":"ses_x","error":{"type":"provider.invalid-request","message":"Upstream request failed: Model is unavailable.","status":400,"response":{"body":"{\\"error\\":{\\"type\\":\\"server_error\\",\\"message\\":\\"Upstream request failed: Model is unavailable.\\"}}"}}}';
  p.bin("opencode", { stdout: fixture("opencode", "success"), byArgs: {
    "-m opencode/big-pickle": { stdout: midTaskRateLimit, status: 1 },
    "-m opencode/nemotron-free": { stdout: unavailable, status: 1 },
  } });
};

test("a review's fallback after failed free-cloud attempts stays off the reviewed runtime", async () => {
  const p = makeProject(reviewerOver("free-cloud, luna, sonnet"));
  const ctx = p.ctx();
  const original = (await dispatch(ctx, { role: "explorer", tier: "luna", brief: "work", cwd: p.root, detach: false })) as Report;
  freeCloudDown(p);
  const review = (await dispatch(ctx, { role: "reviewer", tags: { reviews: original.run_id }, brief: "review", cwd: p.root, detach: false })) as Report;
  assert.equal(original.runtime, "codex");
  assert.equal(review.status, "done");
  assert.equal(review.runtime, "claude");
  assert.ok(review.attempts.every((a) => a.tier !== "luna"), JSON.stringify(review.attempts));
  assert.doesNotMatch(review.tier_reason!, /reviewed runtime/);
});

test("a review that must come back to the reviewed runtime says so in tier_reason", async () => {
  const p = makeProject(reviewerOver("free-cloud, luna"));
  const ctx = p.ctx();
  const original = (await dispatch(ctx, { role: "explorer", tier: "luna", brief: "work", cwd: p.root, detach: false })) as Report;
  freeCloudDown(p);
  const review = (await dispatch(ctx, { role: "reviewer", tags: { reviews: original.run_id }, brief: "review", cwd: p.root, detach: false })) as Report;
  assert.equal(review.status, "done");
  assert.equal(review.tier, "luna");
  assert.match(review.tier_reason!, /other runtime than codex.*; fell back to luna gpt-6-luna on the reviewed runtime codex: no other runtime was usable$/);
});

test("#133: worker hook commands use the bin beside ctx.self's entry, not the loaded module's", () => {
  const p = makeProject();
  const entryDir = join(p.root, "stable", "src", "cli");
  mkdirSync(entryDir, { recursive: true });
  writeFileSync(join(entryDir, "main.ts"), "");
  writeFileSync(join(entryDir, "bin.ts"), "");
  const ctx = { ...p.ctx(), self: [process.execPath, join(entryDir, "main.ts")] };
  const run = { id: "test-run-133", role: "ts-writer", requested_tier: "sonnet", label: "", tags: {}, brief_path: "b", checkout: p.root, cwd: p.root, timeout_s: 60, deadline_at: Date.now() + 60_000, created_at: Date.now(), status: "running" as const };
  const tier = ctx.cfg.tiers.find((t) => t.name === "sonnet")!;
  const attempt = buildAttempt(ctx, run, 1, { tier, model: tier.models[0]! }, ctx.cfg.roles["ts-writer"]!, "b");
  const settings = JSON.parse(attempt.argv[attempt.argv.indexOf("--settings") + 1]!);
  const commands = [settings.hooks.PostToolUse, settings.hooks.Stop, settings.hooks.PreToolUse ?? []].flat()
    .flatMap((h: { hooks: Array<{ command: string }> }) => h.hooks.map(x => x.command));
  const bins = commands.filter((c: string) => /bin\.(ts|js)/.test(c));
  assert.ok(bins.length >= 2, `expected bin hook commands, got ${JSON.stringify(commands)}`);
  for (const c of bins) assert.ok(c.includes(join(entryDir, "bin.ts")), c);
});

test("#329 buildAttempt pre-allows qa_result only for a qa run", () => {
  const p = makeProject();
  const ctx = p.ctx();
  const tier = ctx.cfg.tiers.find((t) => t.runtime === "claude")!;
  const runFor = (role: string) => ({ id: `${role}-329`, role, requested_tier: tier.name, label: "", tags: {}, brief_path: "b", checkout: p.root, cwd: p.root, timeout_s: 60, deadline_at: Date.now() + 60_000, created_at: Date.now(), status: "running" as const });
  const writer = buildAttempt(ctx, runFor("ts-writer"), 1, { tier, model: tier.models[0]! }, ctx.cfg.roles["ts-writer"]!, "brief");
  const qa = buildAttempt(ctx, runFor("qa"), 1, { tier, model: tier.models[0]! }, ctx.cfg.roles["ts-writer"]!, "brief");
  assert.equal(writer.argv.includes("mcp__maestro__qa_result"), false);
  assert.ok(qa.argv.includes("mcp__maestro__qa_result"));
});

test("F10 S12 buildAttempt installs _lease-hook only for Claude and from ctx.self bin", () => {
  const p = makeProject();
  const entryDir = join(p.root, "stable", "src", "cli");
  mkdirSync(entryDir, { recursive: true });
  writeFileSync(join(entryDir, "main.ts"), ""); writeFileSync(join(entryDir, "bin.ts"), "");
  const ctx = { ...p.ctx(), self: [process.execPath, join(entryDir, "main.ts")] };
  const run = { id: "f10-run", role: "ts-writer", requested_tier: "sonnet", label: "", tags: {}, brief_path: "b", checkout: p.root, cwd: p.root, timeout_s: 60, deadline_at: Date.now() + 60_000, created_at: Date.now(), status: "running" as const };
  for (const name of ["claude", "codex", "opencode", "grok"] as const) {
    const baseTier = name === "claude" ? ctx.cfg.tiers.find((t) => t.runtime === "claude")! : ctx.cfg.tiers.find((t) => t.runtime !== "claude")!;
    const tier = { ...baseTier, runtime: name };
    const attempt = buildAttempt(ctx, run, 1, { tier, model: tier.models[0]! }, ctx.cfg.roles["ts-writer"]!, "brief");
    const settingsIndex = attempt.argv.indexOf("--settings");
    const settings = settingsIndex < 0 ? undefined : JSON.parse(attempt.argv[settingsIndex + 1]!);
    const leaseHooks = settings?.hooks?.PreToolUse ?? [];
    assert.equal(leaseHooks.length > 0, name === "claude", name);
    if (name === "claude") {
      const entry = leaseHooks.find((hook: { matcher?: string }) => hook.matcher === "Bash");
      assert.ok(entry, "Bash PreToolUse matcher");
      assert.equal(entry.hooks[0].timeout, 5);
      assert.ok(entry.hooks[0].command.includes(join(entryDir, "bin.ts")));
      assert.ok(entry.hooks[0].command.includes("_lease-hook"));
    } else {
      assert.ok(!attempt.argv.includes("_lease-hook"), name);
    }
  }
});
