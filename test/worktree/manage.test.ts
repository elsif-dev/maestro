import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { UsageError } from "../../src/dispatch/launch.ts";
import { MAIN_FILE } from "../../src/cli/context.ts";
import { herdrMux, shQuote } from "../../src/mux/herdr.ts";
import { MuxUnavailable } from "../../src/mux/mux.ts";
import { assignPorts } from "../../src/ports/assign.ts";
import { recordPath, serve, stopServe, type ServeRecord } from "../../src/serve/lifecycle.ts";
import { COORDINATION_SECTION, withCoordination } from "../../src/worktree/coordination.ts";
import { createWorktree, namedWorktreePath, relinkWorktree, removeNamedWorktree, startWork } from "../../src/worktree/manage.ts";
import { WorktreeError } from "../../src/worktree/worktree.ts";
import { registerServeHost } from "../../src/serve/host-lifecycle.ts";
import { fakeHerdr } from "../helpers/fake-herdr.ts";
import { fakeGh } from "../helpers/fake-gh.ts";
import { commitInit, CONFIG, makeProject, until } from "../helpers/project.ts";
import { initRepo } from "../helpers/git.ts";
import { tempDir } from "../helpers/tmp.ts";

const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const processAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const linkedConfig = CONFIG.replace("multiplexer: none\n", "multiplexer: none\nworktree_links: [node_modules]\n");

test("S6 create and start worktree routes register without a serve mux tab or child process", async (t) => {
  const { p } = project();
  const fake = fakeHerdr(join(p.root, "fake-herdr"));
  t.after(() => { stopFakePaneChildren(fake); p.store.close(); });
  const ctx = p.ctx({ mux: herdrMux({ env: p.ctx().env, store: p.store, runsDir: p.runsDir, bin: fake.bin }), ports: freePorts });

  // `createWorktree` alone (no mux-visible serve tab API involved at all).
  const created = await createWorktree(ctx, { branch: "feat/s6-created" });
  assert.equal(fake.state().tabs.some((tab) => tab.label === "serve"), false);

  // `startWork` must register and return a real {url,port} serve result without
  // opening a serve tab or running `serve --foreground` in any pane — today it
  // still opens one, so this is expected to fail until Task 5 wires the host in.
  const started = await startWork(ctx, { branch: "feat/s6-started", prompt: "hi" });
  assert.equal(fake.state().tabs.some((tab) => tab.label === "serve"), false);
  assert.ok(!fake.calls().some((call) => call.argv.some((arg) => arg.includes("--foreground"))));
  assert.equal(typeof started.serve, "object");
  const expectedPort = (await assignPorts(ctx, { path: started.path, branch: "feat/s6-started", services: ["maestro"] })).ports.maestro;
  assert.deepEqual(started.serve, { url: `http://127.0.0.1:${expectedPort}`, port: expectedPort });

  // The shared host (Task 4+) is what `createWorktree` would register `created`
  // through; until then this throws "not implemented" rather than resolving.
  await registerServeHost({
    stateDir: tempDir("maestro-serve-host-worktree-"), entry: "/repo/src/cli/main.ts",
    spawn: async () => ({ pid: 52 }), kill: async () => undefined, isAlive: () => true,
    ownsProcess: () => true, fetchHealth: async () => ({ pid: 52 }),
    clock: { now: () => 1, sleep: async () => undefined },
    registration: { root: created.path, main: p.root, branch: "feat/s6-created", docsPort: expectedPort! },
  });
});

function project(link = false) {
  const p = makeProject(link ? linkedConfig : CONFIG);
  if (link) {
    mkdirSync(join(p.root, "node_modules"));
    writeFileSync(join(p.root, ".gitignore"), "node_modules/\n");
  }
  const base = commitInit(p.root);
  return { p, base };
}

function issueProject() {
  const p = makeProject(CONFIG.replace("multiplexer: none\n", "multiplexer: none\nissue_tracker: { kind: github, repo: o/r }\n"));
  commitInit(p.root);
  const fake = fakeGh(p.binDir, { issues: [{ id: 1042, number: 42, title: "Fix login flow", body: "Details", state: "open", labels: [], type: "Bug", assignees: ["bob"], html_url: "https://github.com/o/r/issues/42" }] });
  return { p, fake };
}

function herdrContext(p: ReturnType<typeof makeProject>, fake: ReturnType<typeof fakeHerdr>) {
  return p.ctx({ mux: herdrMux({ env: p.ctx().env, store: p.store, runsDir: p.runsDir, bin: fake.bin }), ports: freePorts });
}

function stopFakePaneChildren(fake: ReturnType<typeof fakeHerdr>): void {
  for (const pane of fake.state().panes) {
    if (!pane.pid) continue;
    try { process.kill(pane.pid, "SIGTERM"); } catch { /* Already exited. */ }
  }
}

async function reusedWorktree(p: ReturnType<typeof makeProject>, fake: ReturnType<typeof fakeHerdr>, branch: string) {
  const ctx = p.ctx({ ports: freePorts });
  const created = await createWorktree(ctx, { branch });
  const env = p.ctx().env;
  const opened = spawnSync(fake.bin, ["worktree", "open", "--path", created.path, "--cwd", p.root, "--label", branch, "--no-focus"], { encoding: "utf8", env });
  assert.equal(opened.status, 0, opened.stderr);
  const workspace = JSON.parse(opened.stdout).result.workspace.workspace_id as string;
  const mux = herdrMux({ env, store: p.store, runsDir: p.runsDir, bin: fake.bin });
  p.store.muxState.set("worktree", created.path, JSON.stringify({ mux: "herdr", ref: { session: null, workspace }, links: [] }));
  return { ctx: p.ctx({ mux, ports: freePorts }), path: created.path, workspace, branch };
}

test("start with issue URL derives branch and prompt, claims it, and records ref", async () => {
  const { p, fake } = issueProject();
  const out = await startWork(p.ctx(), { issue: "https://github.com/O/R/issues/42" });
  assert.equal(out.branch, "fix/42-fix-login-flow");
  assert.deepEqual(out.issue, { ref: "#42", url: "https://github.com/o/r/issues/42", claimed: true });
  assert.equal(readFileSync(join(p.runsDir, "start-fix-42-fix-login-flow.prompt.md"), "utf8"), withCoordination("Work on https://github.com/o/r/issues/42: Fix login flow\n\nDetails"));
  assert.deepEqual(fake.state().issues[0]?.assignees, ["bob", "me"]);
  assert.deepEqual(fake.state().issues[0]?.labels, ["status:in-progress"]);
  assert.deepEqual(fake.state().issues[0]?.comments, ["Started on branch `fix/42-fix-login-flow`."]);
  assert.equal(JSON.parse(p.store.muxState.get("worktree", out.path)!).issue, "#42");
});

test("explicit branch and prompt override defaults while labels are added", async () => {
  const { p, fake } = issueProject();
  const out = await startWork(p.ctx(), { issue: "42", branch: "custom/name", prompt: "custom", issueLabels: ["working"] });
  assert.equal(out.branch, "custom/name");
  assert.equal(readFileSync(join(p.runsDir, "start-custom-name.prompt.md"), "utf8"), withCoordination("custom"));
  assert.deepEqual(fake.state().issues[0]?.labels, ["status:in-progress", "working"]);
});

test("tracker failure precedes worktree creation; claim failure keeps worktree", async () => {
  const { p, fake } = issueProject();
  const off = { ...p.ctx().cfg, issue_tracker: { kind: "none" as const } };
  await assert.rejects(startWork(p.ctx({ cfg: off }), { issue: "#42" }), /issue tracking is off/);
  assert.equal(existsSync(namedWorktreePath(p.root, "fix/42-fix-login-flow")), false);
  fake.set({ rateLimitOnce: true });
  await assert.rejects(startWork(p.ctx(), { issue: "#42" }), /rate limit/i);
  assert.equal(existsSync(namedWorktreePath(p.root, "fix/42-fix-login-flow")), false);
  fake.set({ assigneeFailureOnce: true });
  const out = await startWork(p.ctx(), { issue: "#42", branch: "feat/claim-fails", prompt: "work" });
  assert.equal(out.issue?.claimed, false);
  assert.match(out.issue?.error ?? "", /assignee failure/);
  assert.equal(existsSync(out.path), true);
});

test("remove releases saved issue, preserving assignment for merged branches", async () => {
  const { p, fake } = issueProject();
  const first = await startWork(p.ctx(), { issue: "#42", branch: "feat/unmerged", issueLabels: ["stage:design"] });
  writeFileSync(join(first.path, "change.txt"), "x");
  git(first.path, "add", "change.txt");
  git(first.path, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "change");
  const removed = await removeNamedWorktree(p.ctx(), { branch: first.branch });
  assert.equal(removed.issue_released, true);
  assert.equal(removed.branch_deleted, false);
  assert.deepEqual(fake.state().issues[0]?.assignees, ["bob"]);
  assert.deepEqual(fake.state().issues[0]?.labels, ["stage:design"]);
  const second = await startWork(p.ctx(), { issue: "#42", branch: "feat/merged" });
  fake.set({ issues: fake.state().issues.map(issue => ({ ...issue, labels: issue.labels.filter(label => label !== "status:in-progress") })) });
  const merged = await removeNamedWorktree(p.ctx(), { branch: second.branch });
  assert.equal(merged.issue_released, true);
  assert.equal(merged.branch_deleted, true);
  assert.deepEqual(fake.state().issues[0]?.assignees, ["bob", "me"]);
  assert.deepEqual(fake.state().issues[0]?.labels, ["stage:design"]);
  const calls = fake.calls().length;
  const plain = await createWorktree(p.ctx(), { branch: "feat/plain" });
  const noIssue = await removeNamedWorktree(p.ctx(), { branch: plain.branch });
  assert.equal("issue_released" in noIssue, false);
  assert.equal(fake.calls().length, calls);
});

test("remove reports release failure after removing the worktree", async () => {
  const { p, fake } = issueProject();
  const started = await startWork(p.ctx(), { issue: "#42", branch: "feat/release-fails" });
  writeFileSync(join(started.path, "change.txt"), "x");
  git(started.path, "add", "change.txt");
  git(started.path, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "change");
  fake.set({ assigneeFailureOnce: true });
  const removed = await removeNamedWorktree(p.ctx(), { branch: started.branch });
  assert.equal(removed.issue_released, false);
  assert.equal(existsSync(started.path), false);
  assert.deepEqual(fake.state().issues[0]?.labels, []);
});

test("create new named branch at main HEAD with its configured link", async () => {
  const { p, base } = project(true);
  const out = await createWorktree(p.ctx(), { branch: "feat/x" });
  assert.deepEqual(out, { branch: "feat/x", path: namedWorktreePath(p.root, "feat/x"), base, workspace: null, ports: {}, hint: "No ports assigned. If this worktree runs services, call ports(...) with them." });
  assert.equal(out.path, join(p.root, ".maestro", "worktrees", "feat-x"));
  assert.equal(git(out.path, "branch", "--show-current"), "feat/x");
  assert.equal(git(p.root, "rev-parse", "feat/x"), base);
  assert.equal(lstatSync(join(out.path, "node_modules")).isSymbolicLink(), true);
  assert.equal(readlinkSync(join(out.path, "node_modules")), join(p.root, "node_modules"));
  assert.deepEqual(JSON.parse(p.store.muxState.get("worktree", out.path)!), { mux: "none", ref: null, links: ["node_modules"] });
});

const freePorts = { isFree: async (_port: number) => true };

test("create assigns configured and given services", async () => {
  const { p } = project();
  const ctx = p.ctx({ ports: freePorts, cfg: { ...p.ctx().cfg, services: { web: 3000 } } });
  const out = await createWorktree(ctx, { branch: "feat/ports", services: ["api"] });
  assert.deepEqual(Object.keys(out.ports), ["web", "api"]);
  assert.equal(out.hint, undefined);
  assert.match(readFileSync(join(out.path, ".env.worktree"), "utf8"), /WEB_PORT=\d+\nAPI_PORT=\d+/);
});

test("create with no services gives a hint and writes no env file", async () => {
  const { p } = project();
  const out = await createWorktree(p.ctx(), { branch: "feat/empty-services" });
  assert.match(out.hint ?? "", /No ports assigned/);
  assert.equal(existsSync(join(out.path, ".env.worktree")), false);
});

test("create keeps a recorded worktree when port assignment fails", async () => {
  const { p } = project();
  p.store.ports.insert([{ branch: "other", service: "web", port: 20000 }], Date.now());
  const cfg = { ...p.ctx().cfg, services: { web: 3000 }, ports: { range: [20000, 20009] as [number, number], block: 10 } };
  await assert.rejects(createWorktree(p.ctx({ cfg, ports: freePorts }), { branch: "feat/full" }), (e: unknown) => e instanceof UsageError && /no free port block/.test(e.message));
  const path = namedWorktreePath(p.root, "feat/full");
  assert.equal(existsSync(path), true);
  assert.notEqual(p.store.muxState.get("worktree", path), undefined);
});

test("startWork passes ports to the controller and its fallback command", async () => {
  const { p } = project();
  const fake = fakeHerdr(join(p.root, "fake-herdr"));
  const ctx = p.ctx({ mux: herdrMux({ env: p.ctx().env, store: p.store, runsDir: p.runsDir, bin: fake.bin }), ports: freePorts });
  const started = await startWork(ctx, { branch: "feat/controller-port", prompt: "hi", services: ["web"] });
  assert.equal(started.controller, "started");
  await until(() => p.calls("claude").length > 0);
  assert.equal(p.calls("claude")[0]?.env.WEB_PORT, String(started.ports.web));
  const fallback = await startWork(p.ctx({ ports: freePorts }), { branch: "feat/fallback-port", prompt: "hi", services: ["web"] });
  assert.match((fallback.controller as { command: string }).command, /set -a && \. \.\/\.env\.worktree && set \+a && claude/);
});

test("remove ignores the env file and releases assigned ports", async () => {
  const { p } = project();
  const ctx = p.ctx({ ports: freePorts });
  const out = await createWorktree(ctx, { branch: "feat/release", services: ["web"] });
  assert.equal(existsSync(join(out.path, ".env.worktree")), true);
  await removeNamedWorktree(ctx, { branch: "feat/release" });
  assert.deepEqual(p.store.ports.list("feat/release"), []);
});

test("create checks out an existing branch and records that branch's HEAD", async () => {
  const { p } = project();
  git(p.root, "branch", "feat/existing");
  git(p.root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-qm", "main advanced");
  const expected = git(p.root, "rev-parse", "feat/existing");
  const out = await createWorktree(p.ctx(), { branch: "feat/existing", base: "HEAD" });
  assert.equal(out.base, expected);
  assert.equal(git(out.path, "rev-parse", "HEAD"), expected);
  assert.equal(git(out.path, "branch", "--show-current"), "feat/existing");
});

test("existing branch base uses its head when a same-named tag points elsewhere", async () => {
  const { p, base } = project();
  git(p.root, "branch", "feat/tagged");
  git(p.root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-qm", "main advanced");
  git(p.root, "tag", "feat/tagged", "HEAD");
  const out = await createWorktree(p.ctx(), { branch: "feat/tagged" });
  assert.equal(out.base, base);
  assert.equal(git(out.path, "rev-parse", "HEAD"), base);
  assert.equal(git(out.path, "branch", "--show-current"), "feat/tagged");
});

test("create resolves an explicit base and rejects bad, reserved, or occupied names", async () => {
  const { p, base } = project();
  git(p.root, "tag", "start", base);
  assert.equal((await createWorktree(p.ctx(), { branch: "feat/base", base: "start" })).base, base);
  await assert.rejects(createWorktree(p.ctx(), { branch: "bad name" }), UsageError);
  await assert.rejects(createWorktree(p.ctx(), { branch: "maestro/run" }), UsageError);
  const path = namedWorktreePath(p.root, "feat/occupied");
  mkdirSync(path, { recursive: true });
  await assert.rejects(createWorktree(p.ctx(), { branch: "feat/occupied" }), WorktreeError);
});

test("fake herdr opens by path and branch label, then closes the stored workspace", async () => {
  const { p } = project();
  const fake = fakeHerdr(join(p.root, "fake-herdr"));
  const ctx = p.ctx({ mux: herdrMux({ env: p.ctx().env, store: p.store, runsDir: p.runsDir, bin: fake.bin }) });
  const out = await createWorktree(ctx, { branch: "feat/x" });
  assert.deepEqual(fake.calls()[0]?.argv, ["worktree", "open", "--path", out.path, "--cwd", p.root, "--label", "feat/x", "--no-focus"]);
  const ref = out.workspace as { workspace: string };
  assert.equal(typeof ref.workspace, "string");
  await removeNamedWorktree(ctx, { branch: "feat/x" });
  assert.ok(fake.calls().some(c => c.argv[0] === "workspace" && c.argv[1] === "close" && c.argv.includes(ref.workspace)));
  assert.equal(p.store.muxState.get("worktree", out.path), undefined);
});

test("startWork runs one quoted prompt in the opened worktree's root pane", async (t) => {
  const { p } = project();
  const fake = fakeHerdr(join(p.root, "fake-herdr"));
  const mux = herdrMux({ env: p.ctx().env, store: p.store, runsDir: p.runsDir, bin: fake.bin });
  const startController = mux.startController!.bind(mux);
  let controllerPane: { pane: string; tab: string } | undefined;
  t.after(() => { stopFakePaneChildren(fake); p.store.close(); });
  const ctx = p.ctx({ mux: { ...mux, async startController(ref, options) {
    controllerPane = await startController(ref, options) as { pane: string; tab: string };
    return controllerPane;
  } } });
  const prompt = `single ' double " dollar $HOME backtick \`here\`\nsecond line`;
  const out = await startWork(ctx, { branch: "feat/start", prompt, reportTo: "main-session" });
  assert.equal(out.controller, "started");
  const ws = (out.workspace as { workspace: string }).workspace;
  assert.equal(controllerPane?.tab, `${ws}:t1`);
  assert.equal(fake.state().tabs.find(t => t.id === controllerPane?.tab)?.label, "controller");
  assert.deepEqual(fake.calls().find(c => c.argv[0] === "pane" && c.argv[1] === "run")?.argv.slice(0, 3), ["pane", "run", controllerPane?.pane]);
  await until(() => p.calls("claude").length > 0);
  assert.deepEqual(p.calls("claude")[0]?.argv, [withCoordination(prompt, { reportTo: "main-session" })]);
  assert.match(p.calls("claude")[0]?.argv[0] ?? "", /main-session/);
  assert.equal(p.calls("claude")[0]?.argv[0]?.split(COORDINATION_SECTION).length - 1, 1);
  const [script, mode] = Object.entries(fake.state().launchModes ?? {})[0] ?? [];
  assert.equal(mode, 0o600);
  await until(() => !existsSync(script!));
});

test("startWork with none mux returns a working command and preserves the prompt", async () => {
  const { p } = project();
  const prompt = `quote ' and " and $HOME and \`tick\`\nnext line`;
  const out = await startWork(p.ctx(), { branch: "feat/fallback", prompt, mux: "none", reportTo: "main-session" });
  assert.equal(out.workspace, null);
  assert.equal(typeof out.controller, "object");
  const command = (out.controller as { command: string }).command;
  const promptFile = join(p.runsDir, "start-feat-fallback.prompt.md");
  assert.equal(readFileSync(promptFile, "utf8"), withCoordination(prompt, { reportTo: "main-session" }));
  assert.match(readFileSync(promptFile, "utf8"), /main-session/);
  assert.equal(readFileSync(promptFile, "utf8").split(COORDINATION_SECTION).length - 1, 1);
  assert.equal(lstatSync(promptFile).mode & 0o777, 0o600);
  execFileSync("sh", ["-c", command], { env: p.ctx().env });
  assert.deepEqual(p.calls("claude")[0]?.argv, [withCoordination(prompt, { reportTo: "main-session" })]);
  await assert.rejects(startWork(p.ctx(), { branch: "feat/empty", prompt: "" }), UsageError);
  await assert.rejects(startWork(p.ctx(), { branch: "feat/nul", prompt: "x\0y" }), UsageError);
});

test("startWork reports why serve was skipped when there is no mux", async () => {
  const { p } = project();
  try {
    const out = await startWork(p.ctx({ ports: freePorts }), { branch: "feat/no-serve-mux", prompt: "hi", mux: "none" });
    assert.deepEqual(out.serve, { reason: "no-mux" });
  } finally { p.store.close(); }
});

test("startWork adds an unfocused serve tab after the controller in a new workspace", async (t) => {
  const { p } = project();
  const fake = fakeHerdr(join(p.root, "fake-herdr"));
  t.after(() => { stopFakePaneChildren(fake); p.store.close(); });
  const ctx = p.ctx({ mux: herdrMux({ env: p.ctx().env, store: p.store, runsDir: p.runsDir, bin: fake.bin }), ports: freePorts });
  const out = await startWork(ctx, { branch: "feat/serve-tab", prompt: "hi" });
  const tabs = fake.state().tabs;
  const serveTab = tabs.find(tab => tab.label === "serve");
  assert.ok(serveTab);
  const calls = fake.calls().map(call => call.argv);
  const serveCreate = calls.findIndex(argv => argv[0] === "tab" && argv[1] === "create" && argv.includes("serve"));
  assert.ok(serveCreate >= 0);
  assert.ok(calls.some(argv => argv[0] === "tab" && argv[1] === "create" && argv.includes("--no-focus")));
  const run = calls.findLast(argv => argv[0] === "pane" && argv[1] === "run");
  assert.equal(run?.[3], [...ctx.self, "serve", "--foreground", out.path].map(shQuote).join(" "));
  assert.doesNotMatch(run?.[3] ?? "", /^exec\b/);
  const paneRuns = calls.map((argv, index) => ({ argv, index })).filter(item => item.argv[0] === "pane" && item.argv[1] === "run");
  assert.ok(paneRuns.length >= 2);
  assert.ok(paneRuns[0]!.index < serveCreate && serveCreate < paneRuns.at(-1)!.index);
  assert.equal(typeof out.serve, "object");
});

test("reopening with a serve tab at the worktree cwd leaves its pane untouched and returns its URL", async (t) => {
  const { p } = project();
  const fake = fakeHerdr(join(p.root, "fake-herdr"));
  t.after(() => { stopFakePaneChildren(fake); p.store.close(); });
  const reused = await reusedWorktree(p, fake, "feat/serve-existing");
  const original = fake.state().panes.find(item => item.workspace === reused.workspace)!;
  const made = spawnSync(fake.bin, ["tab", "create", "--workspace", reused.workspace, "--label", "serve", "--cwd", reused.path, "--no-focus"], { encoding: "utf8", env: p.ctx().env });
  assert.equal(made.status, 0, made.stderr);
  const servePane = JSON.parse(made.stdout).result.root_pane.pane_id as string;
  const before = fake.calls().length;
  const out = await startWork(reused.ctx, { branch: reused.branch, prompt: "again", reopen: true });
  const expected = await assignPorts(reused.ctx, { path: reused.path, branch: reused.branch, services: ["maestro"] });
  const pane = fake.state().panes.find(item => item.id === servePane)!;
  assert.equal(pane.typed.length, 0);
  assert.equal(fake.state().panes.find(item => item.id === original.id)?.typed.length, 0);
  assert.deepEqual(out.serve, { url: `http://127.0.0.1:${expected.ports.maestro}`, port: expected.ports.maestro });
  assert.equal(fake.calls().slice(before).some(call => call.argv[0] === "pane" && call.argv[1] === "run" && call.argv[2] === servePane), false);
});

test("reopening without a serve tab creates one", async (t) => {
  const { p } = project();
  const fake = fakeHerdr(join(p.root, "fake-herdr"));
  t.after(() => { stopFakePaneChildren(fake); p.store.close(); });
  const reused = await reusedWorktree(p, fake, "feat/serve-missing");
  const out = await startWork(reused.ctx, { branch: reused.branch, prompt: "again", reopen: true });
  assert.ok(fake.state().tabs.some(tab => tab.label === "serve"));
  assert.equal(typeof out.serve, "object");
});

test("fresh worktree reuses the serve tab in a workspace herdr already has open", async (t) => {
  const { p } = project();
  const fake = fakeHerdr(join(p.root, "fake-herdr"));
  t.after(() => { stopFakePaneChildren(fake); p.store.close(); });
  const branch = "feat/fresh-workspace-serve-open";
  const path = namedWorktreePath(p.root, branch);
  const env = p.ctx().env;
  const opened = spawnSync(fake.bin, ["worktree", "open", "--path", path, "--cwd", p.root, "--label", branch, "--no-focus"], { encoding: "utf8", env });
  assert.equal(opened.status, 0, opened.stderr);
  const workspace = JSON.parse(opened.stdout).result.workspace.workspace_id as string;
  const serveTab = spawnSync(fake.bin, ["tab", "create", "--workspace", workspace, "--label", "serve", "--cwd", path, "--no-focus"], { encoding: "utf8", env });
  assert.equal(serveTab.status, 0, serveTab.stderr);
  const servePane = JSON.parse(serveTab.stdout).result.root_pane.pane_id as string;
  const before = fake.calls().length;

  const ctx = p.ctx({ mux: herdrMux({ env, store: p.store, runsDir: p.runsDir, bin: fake.bin }), ports: freePorts });
  const out = await startWork(ctx, { branch, prompt: "hi" });
  const calls = fake.calls().slice(before).map(call => call.argv);
  assert.equal(calls.some(argv => argv[0] === "tab" && argv[1] === "create" && argv.includes("serve")), false);
  assert.equal(calls.some(argv => argv[0] === "pane" && argv[1] === "run" && argv[2] === servePane), false);
  assert.equal(fake.state().panes.find(pane => pane.id === servePane)?.typed.length, 0);
  assert.equal(typeof out.serve, "object");
});

test("controller start failure with a workspace still opens the serve tab and leaves the original pane alone", async (t) => {
  const { p } = project();
  const fake = fakeHerdr(join(p.root, "fake-herdr"));
  t.after(() => { stopFakePaneChildren(fake); p.store.close(); });
  const reused = await reusedWorktree(p, fake, "feat/serve-controller-fallback");
  const original = fake.state().panes.find(pane => pane.workspace === reused.workspace)!;
  fake.failRunOnce();
  const out = await startWork(reused.ctx, { branch: reused.branch, prompt: "again", reopen: true });
  assert.equal(typeof out.controller, "object");
  assert.ok(fake.state().tabs.some(tab => tab.label === "serve"));
  assert.equal(fake.state().panes.find(pane => pane.id === original.id)?.typed.length, 0);
});

test("serve_tab false skips the tab with the disabled reason", async (t) => {
  const { p } = project();
  const fake = fakeHerdr(join(p.root, "fake-herdr"));
  t.after(() => { stopFakePaneChildren(fake); p.store.close(); });
  const base = herdrContext(p, fake);
  const ctx = { ...base, cfg: { ...base.cfg, serve_tab: false } } as typeof base;
  const out = await startWork(ctx, { branch: "feat/serve-disabled", prompt: "hi" });
  assert.deepEqual(out.serve, { reason: "disabled" });
  assert.equal(fake.state().tabs.some(tab => tab.label === "serve"), false);
});

test("mux with a workspace but no openTab reports no-open-tab", async (t) => {
  const { p } = project();
  const fake = fakeHerdr(join(p.root, "fake-herdr"));
  t.after(() => { stopFakePaneChildren(fake); p.store.close(); });
  const base = herdrContext(p, fake);
  const mux = { ...base.mux, openTab: undefined };
  const out = await startWork({ ...base, mux }, { branch: "feat/serve-no-open-tab", prompt: "hi" });
  assert.deepEqual(out.serve, { reason: "no-open-tab" });
});

test("findTab failure keeps controller start and reports lookup-failed once", async (t) => {
  const { p } = project();
  const fake = fakeHerdr(join(p.root, "fake-herdr"));
  t.after(() => { stopFakePaneChildren(fake); p.store.close(); });
  const reused = await reusedWorktree(p, fake, "feat/serve-lookup-failed");
  const original = reused.ctx.mux;
  const ctx = { ...reused.ctx, mux: { ...original, findTab: async () => { throw new MuxUnavailable("offline"); } } };
  let stderr = "";
  const write = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array) => { stderr += chunk.toString(); return true; }) as typeof process.stderr.write;
  try {
    const out = await startWork(ctx as typeof reused.ctx, { branch: reused.branch, prompt: "again", reopen: true });
    assert.equal(out.controller, "started");
    assert.deepEqual(out.serve, { reason: "lookup-failed" });
  } finally { process.stderr.write = write; }
  assert.equal(stderr.trim().split("\n").length, 1);
});

test("openTab failure keeps controller start and reports open-failed once", async (t) => {
  const { p } = project();
  const fake = fakeHerdr(join(p.root, "fake-herdr"));
  t.after(() => { stopFakePaneChildren(fake); p.store.close(); });
  const base = herdrContext(p, fake);
  const mux = { ...base.mux, openTab: async () => { throw new Error("pane unavailable"); } };
  let stderr = "";
  const write = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array) => { stderr += chunk.toString(); return true; }) as typeof process.stderr.write;
  try {
    const out = await startWork({ ...base, mux }, { branch: "feat/serve-open-failed", prompt: "hi" });
    assert.equal(out.controller, "started");
    assert.deepEqual(out.serve, { reason: "open-failed" });
  } finally { process.stderr.write = write; }
  assert.equal(stderr.trim().split("\n").length, 1);
});

test("serve port assignment failure keeps controller start and reports ports once", async (t) => {
  const { p } = project();
  const fake = fakeHerdr(join(p.root, "fake-herdr"));
  t.after(() => { stopFakePaneChildren(fake); p.store.close(); });
  const base = herdrContext(p, fake);
  const ctx = {
    ...base,
    cfg: { ...base.cfg, ports: { range: [20000, 20000] as [number, number], block: 1 } },
    ports: { isFree: async () => false },
  };
  let stderr = "";
  const write = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array) => { stderr += chunk.toString(); return true; }) as typeof process.stderr.write;
  try {
    const out = await startWork(ctx as typeof base, { branch: "feat/serve-ports-failed", prompt: "hi" });
    assert.equal(out.controller, "started");
    assert.deepEqual(out.serve, { reason: "ports" });
    assert.equal(fake.state().tabs.some(tab => tab.label === "serve"), false);
  } finally { process.stderr.write = write; }
  assert.equal(stderr.trim().split("\n").length, 1);
});

test("clean remove stops serve before closing the workspace", async (t) => {
  const { p } = project();
  const ctx = p.ctx({ self: [process.execPath, MAIN_FILE], ports: freePorts });
  const worktree = await createWorktree(ctx, { branch: "feat/remove-serve" });
  const server = await serve(ctx, { cwd: worktree.path });
  t.after(async () => { await stopServe(ctx, { branch: worktree.branch }); p.store.close(); });
  const ref = { workspace: "w-remove-test" };
  p.store.muxState.set("worktree", worktree.path, JSON.stringify({ mux: "none", ref, links: [] }));
  let signalSent = false;
  let snapshot: { recordGone: boolean; signalSent: boolean } | undefined;
  const kill = process.kill;
  process.kill = ((pid: number, signal?: NodeJS.Signals | number) => {
    if (pid === server.pid && signal === "SIGTERM") signalSent = true;
    return kill(pid, signal);
  }) as typeof process.kill;
  ctx.mux = {
    ...ctx.mux,
    async closeWorktree() {
      snapshot = { recordGone: !existsSync(recordPath(p.root, worktree.branch)), signalSent };
    },
  };
  let result: Awaited<ReturnType<typeof removeNamedWorktree>>;
  try { result = await removeNamedWorktree(ctx, { branch: worktree.branch }); }
  finally { process.kill = kill; }
  assert.equal(result.removed, true);
  assert.deepEqual(snapshot, { recordGone: true, signalSent: true });
});

test("dirty remove keeps the serve record and workspace open", async (t) => {
  const { p } = project();
  const ctx = p.ctx({ self: [process.execPath, MAIN_FILE], ports: freePorts });
  const worktree = await createWorktree(ctx, { branch: "feat/dirty-serve" });
  const server = await serve(ctx, { cwd: worktree.path });
  t.after(async () => { await stopServe(ctx, { branch: worktree.branch }); p.store.close(); });
  writeFileSync(join(worktree.path, "untracked.txt"), "dirty\n");
  let closed = false;
  p.store.muxState.set("worktree", worktree.path, JSON.stringify({ mux: "none", ref: { workspace: "w-dirty-test" }, links: [] }));
  ctx.mux = { ...ctx.mux, async closeWorktree() { closed = true; } };
  await assert.rejects(removeNamedWorktree(ctx, { branch: worktree.branch }), /worktree has changes/);
  assert.equal(existsSync(recordPath(p.root, worktree.branch)), true);
  assert.equal(processAlive(server.pid), true);
  assert.equal(closed, false);
});

test("startWork rejects invalid reportTo before creating a worktree", async () => {
  const { p } = project();
  for (const reportTo of ["", "  ", "main\nsession", "main\rsession", "main\0session", "x".repeat(301)]) {
    await assert.rejects(startWork(p.ctx(), { branch: "feat/invalid-report-to", prompt: "Task", reportTo }), UsageError);
  }
  assert.equal(existsSync(namedWorktreePath(p.root, "feat/invalid-report-to")), false);
});

test("startWork creates a missing runs directory for a prompt file", async () => {
  const { p } = project();
  rmSync(p.runsDir, { recursive: true, force: true });
  const out = await startWork(p.ctx(), { branch: "feat/fresh-none", prompt: "fresh prompt", mux: "none" });
  assert.equal(typeof out.controller, "object");
  assert.equal(readFileSync(join(p.runsDir, "start-feat-fresh-none.prompt.md"), "utf8"), withCoordination("fresh prompt"));
});

test("startWork creates a missing runs directory for a Herdr launch script", async () => {
  const { p } = project();
  const fake = fakeHerdr(join(p.root, "fake-herdr"));
  const ctx = p.ctx({ mux: herdrMux({ env: p.ctx().env, store: p.store, runsDir: p.runsDir, bin: fake.bin }) });
  rmSync(p.runsDir, { recursive: true, force: true });
  const out = await startWork(ctx, { branch: "feat/fresh-herdr", prompt: "fresh prompt" });
  assert.equal(out.controller, "started");
  assert.equal(Object.values(fake.state().launchModes ?? {})[0], 0o600);
  await until(() => p.calls("claude").length > 0);
  assert.deepEqual(p.calls("claude")[0]?.argv, [withCoordination("fresh prompt")]);
});

test("startWork returns command when herdr cannot open the workspace", async () => {
  const { p } = project();
  const fake = fakeHerdr(join(p.root, "fake-herdr"));
  fake.freeze();
  const ctx = p.ctx({ mux: herdrMux({ env: p.ctx().env, store: p.store, runsDir: p.runsDir, bin: fake.bin }) });
  const out = await startWork(ctx, { branch: "feat/offline", prompt: "work" });
  assert.equal(out.workspace, null);
  assert.equal(typeof out.controller, "object");
});

test("startWork preserves the worktree and removes the launch script when pane run fails", async () => {
  const { p } = project();
  const fake = fakeHerdr(join(p.root, "fake-herdr"));
  fake.failRunOnce();
  const ctx = p.ctx({ mux: herdrMux({ env: p.ctx().env, store: p.store, runsDir: p.runsDir, bin: fake.bin }) });
  const out = await startWork(ctx, { branch: "feat/run-failed", prompt: "keep going" });
  assert.equal(existsSync(out.path), true);
  assert.equal(typeof out.controller, "object");
  const [script] = Object.keys(fake.state().launchModes ?? {});
  assert.ok(script);
  assert.equal(existsSync(script), false);
  assert.equal(readFileSync(join(p.runsDir, "start-feat-run-failed.prompt.md"), "utf8"), withCoordination("keep going"));
});

test("remove refuses untracked and modified files, keeping the worktree", async () => {
  const { p } = project(true);
  const out = await createWorktree(p.ctx(), { branch: "feat/x" });
  writeFileSync(join(out.path, ".maestro", "config.yml"), "changed");
  await assert.rejects(removeNamedWorktree(p.ctx(), { branch: "feat/x" }), (e: unknown) => e instanceof UsageError && /config\.yml/.test(e.message));
  git(out.path, "restore", ".maestro/config.yml");
  writeFileSync(join(out.path, "new.txt"), "new");
  await assert.rejects(removeNamedWorktree(p.ctx(), { branch: "feat/x" }), (e: unknown) => e instanceof UsageError && /new\.txt/.test(e.message));
  assert.equal(existsSync(out.path), true);
  execFileSync("git", ["-C", out.path, "add", "new.txt"]);
  await assert.rejects(removeNamedWorktree(p.ctx(), { branch: "feat/x" }), (e: unknown) => e instanceof UsageError && /new\.txt/.test(e.message));
  assert.equal(existsSync(out.path), true);
});

test("remove refuses a colliding branch name without touching the other worktree", async () => {
  const { p } = project();
  const out = await createWorktree(p.ctx(), { branch: "feat/x" });
  await assert.rejects(createWorktree(p.ctx(), { branch: "feat-x" }), WorktreeError);
  await assert.rejects(removeNamedWorktree(p.ctx(), { branch: "feat-x" }), (e: unknown) =>
    e instanceof UsageError && /feat\/x/.test(e.message));
  assert.equal(git(out.path, "branch", "--show-current"), "feat/x");
  assert.equal(existsSync(out.path), true);
  assert.notEqual(p.store.muxState.get("worktree", out.path), undefined);
});

test("remove refuses a worktree switched to another branch", async () => {
  const { p } = project();
  const out = await createWorktree(p.ctx(), { branch: "feat/x" });
  git(out.path, "switch", "-c", "feat/other");
  await assert.rejects(removeNamedWorktree(p.ctx(), { branch: "feat/x" }), (e: unknown) =>
    e instanceof UsageError && /feat\/other/.test(e.message));
  assert.equal(git(out.path, "branch", "--show-current"), "feat/other");
  assert.equal(existsSync(out.path), true);
  assert.notEqual(p.store.muxState.get("worktree", out.path), undefined);
});

test("remove refuses a recorded link replaced by an ignored real directory", async () => {
  const { p } = project(true);
  const out = await createWorktree(p.ctx(), { branch: "feat/x" });
  const link = join(out.path, "node_modules");
  rmSync(link);
  mkdirSync(link);
  writeFileSync(join(link, "mine.txt"), "keep");
  await assert.rejects(removeNamedWorktree(p.ctx(), { branch: "feat/x" }), (e: unknown) =>
    e instanceof UsageError && /node_modules/.test(e.message));
  assert.equal(lstatSync(link).isDirectory(), true);
  assert.equal(existsSync(join(link, "mine.txt")), true);
  assert.notEqual(p.store.muxState.get("worktree", out.path), undefined);
});

test("remove refuses a replaced link even when its saved state is missing", async () => {
  const { p } = project(true);
  const out = await createWorktree(p.ctx(), { branch: "feat/x" });
  p.store.muxState.delete("worktree", out.path);
  const link = join(out.path, "node_modules");
  rmSync(link);
  mkdirSync(link);
  writeFileSync(join(link, "mine.txt"), "keep");
  await assert.rejects(removeNamedWorktree(p.ctx(), { branch: "feat/x" }), (e: unknown) =>
    e instanceof UsageError && /node_modules/.test(e.message));
  assert.equal(lstatSync(link).isDirectory(), true);
  assert.equal(existsSync(join(link, "mine.txt")), true);
});

test("remove succeeds despite ignored generated build output and scratch files", async () => {
  const { p } = project();
  writeFileSync(join(p.root, ".gitignore"), "dist/\n.superpowers/\n");
  git(p.root, "add", ".gitignore");
  git(p.root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "ignore generated paths");
  const out = await createWorktree(p.ctx(), { branch: "feat/x" });
  mkdirSync(join(out.path, "dist"));
  writeFileSync(join(out.path, "dist", "out.js"), "keep");
  mkdirSync(join(out.path, ".superpowers", "sdd"), { recursive: true });
  writeFileSync(join(out.path, ".superpowers", "sdd", "scratch.md"), "keep");
  const result = await removeNamedWorktree(p.ctx(), { branch: "feat/x" });
  assert.equal(result.removed, true);
  assert.equal(existsSync(out.path), false);
});

test("remove succeeds despite another ignored file", async () => {
  const { p } = project();
  writeFileSync(join(p.root, ".gitignore"), "secret.local\n");
  git(p.root, "add", ".gitignore");
  git(p.root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "ignore a secret file");
  const out = await createWorktree(p.ctx(), { branch: "feat/x" });
  writeFileSync(join(out.path, "secret.local"), "keep");
  const result = await removeNamedWorktree(p.ctx(), { branch: "feat/x" });
  assert.equal(result.removed, true);
  assert.equal(existsSync(out.path), false);
});

test("remove succeeds despite ignored run and log files", async () => {
  const { p } = project();
  writeFileSync(join(p.root, ".gitignore"), ".maestro/runs/\nlogs/\n");
  git(p.root, "add", ".gitignore");
  git(p.root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "ignore logs");
  const out = await createWorktree(p.ctx(), { branch: "feat/x" });
  mkdirSync(join(out.path, ".maestro", "runs"), { recursive: true });
  mkdirSync(join(out.path, "logs"));
  writeFileSync(join(out.path, ".maestro", "runs", "x.log"), "run");
  writeFileSync(join(out.path, "logs", "a.log"), "log");
  const result = await removeNamedWorktree(p.ctx(), { branch: "feat/x" });
  assert.equal(result.removed, true);
  assert.equal(existsSync(out.path), false);
});

test("remove succeeds when ignored status output exceeds git's buffer", async () => {
  const { p } = project();
  writeFileSync(join(p.root, ".gitignore"), "cache/\n");
  git(p.root, "add", ".gitignore");
  git(p.root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "ignore cache");
  const out = await createWorktree(p.ctx(), { branch: "feat/x" });
  const cache = join(out.path, "cache");
  mkdirSync(cache);
  for (let i = 0; i < 30_000; i++) writeFileSync(join(cache, `file-with-a-long-name-${i}`), "x");
  const ignored = execFileSync("git", ["-C", out.path, "status", "--porcelain", "--ignored", "--untracked-files=all"], { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
  assert.ok(ignored.length > 1024 * 1024);
  const result = await removeNamedWorktree(p.ctx(), { branch: "feat/x" });
  assert.equal(result.removed, true);
  assert.equal(existsSync(out.path), false);
});

test("remove still refuses untracked files under a generated path that is not actually ignored", async () => {
  const { p } = project();
  const out = await createWorktree(p.ctx(), { branch: "feat/x" });
  mkdirSync(join(out.path, "dist"));
  writeFileSync(join(out.path, "dist", "out.js"), "untracked, not ignored");
  await assert.rejects(removeNamedWorktree(p.ctx(), { branch: "feat/x" }), (e: unknown) =>
    e instanceof UsageError && /dist/.test(e.message));
  assert.equal(existsSync(join(out.path, "dist", "out.js")), true);
});

test("remove ignores recorded links and deletes a clean merged branch", async () => {
  const { p } = project(true);
  const out = await createWorktree(p.ctx(), { branch: "feat/x" });
  p.store.muxState.delete("worktree", out.path);
  const result = await removeNamedWorktree(p.ctx(), { branch: "feat/x" });
  assert.deepEqual(result, { branch: "feat/x", path: out.path, removed: true, branch_deleted: true });
  assert.equal(existsSync(out.path), false);
  assert.throws(() => git(p.root, "show-ref", "--verify", "refs/heads/feat/x"));
});

test("remove deletes a branch squash-merged into origin/main while local main is behind", async () => {
  const { p } = project();
  git(p.root, "branch", "-M", "main");
  const originDir = join(p.root, "..", `origin-${Math.random().toString(36).slice(2)}.git`);
  initRepo(originDir, { bare: true });
  git(p.root, "remote", "add", "origin", originDir);
  git(p.root, "push", "-q", "-u", "origin", "main");

  const out = await createWorktree(p.ctx(), { branch: "feat/squash" });
  writeFileSync(join(out.path, "a.txt"), "a");
  git(out.path, "add", "a.txt");
  git(out.path, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "a");
  writeFileSync(join(out.path, "b.txt"), "b");
  git(out.path, "add", "b.txt");
  git(out.path, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "b");

  // Simulate a GitHub squash merge landing directly on origin's main, without the local
  // main checkout ever pulling it.
  const mergeBase = git(p.root, "merge-base", "main", "feat/squash");
  const tree = git(p.root, "rev-parse", "feat/squash^{tree}");
  const squashCommit = git(p.root, "-c", "user.name=t", "-c", "user.email=t@t", "commit-tree", tree, "-p", mergeBase, "-m", "squash merge feat/squash");
  git(p.root, "push", "-q", "origin", `${squashCommit}:refs/heads/main`);
  const localMainBefore = git(p.root, "rev-parse", "main");
  git(p.root, "fetch", "-q", "origin");

  const result = await removeNamedWorktree(p.ctx(), { branch: "feat/squash" });
  assert.equal(result.branch_deleted, true);
  assert.equal(result.reason, undefined);
  assert.equal(existsSync(out.path), false);
  assert.throws(() => git(p.root, "show-ref", "--verify", "refs/heads/feat/squash"));
  assert.equal(git(p.root, "rev-parse", "main"), localMainBefore, "local main's working tree and ref are untouched");
});

test("remove deletes a branch rebase-merged onto main at a different sha", async () => {
  const { p } = project();
  const main = git(p.root, "rev-parse", "--abbrev-ref", "HEAD");
  const out = await createWorktree(p.ctx(), { branch: "feat/rebase" });
  writeFileSync(join(out.path, "feature.txt"), "feature change\n");
  git(out.path, "add", "feature.txt");
  git(out.path, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "feature change");

  // Advance main with an unrelated commit so a rebase would land the feature commit at a new sha.
  writeFileSync(join(p.root, "unrelated.txt"), "unrelated\n");
  git(p.root, "add", "unrelated.txt");
  git(p.root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "unrelated");

  // Simulate a GitHub "rebase and merge": replay feat/rebase's commit directly onto main.
  git(p.root, "checkout", "-q", "-b", "tmp-rebase", main);
  git(p.root, "-c", "user.name=t", "-c", "user.email=t@t", "cherry-pick", "feat/rebase");
  git(p.root, "checkout", "-q", main);
  git(p.root, "merge", "-q", "--ff-only", "tmp-rebase");
  git(p.root, "branch", "-D", "tmp-rebase");

  const result = await removeNamedWorktree(p.ctx(), { branch: "feat/rebase" });
  assert.equal(result.branch_deleted, true);
  assert.equal(result.reason, undefined);
});

test("remove keeps a branch whose change was squash-applied to main and then reverted", async () => {
  const { p } = project();
  const out = await createWorktree(p.ctx(), { branch: "feat/revert" });
  writeFileSync(join(out.path, "feature.txt"), "feature change\n");
  git(out.path, "add", "feature.txt");
  git(out.path, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "feature change");

  // Squash-apply feat/revert's diff onto main, then revert it: main's tree ends up
  // identical to before the branch existed, so merging the branch again is not a no-op.
  git(p.root, "-c", "user.name=t", "-c", "user.email=t@t", "cherry-pick", "-n", "feat/revert");
  git(p.root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "squash merge feat/revert");
  const squashSha = git(p.root, "rev-parse", "HEAD");
  git(p.root, "-c", "user.name=t", "-c", "user.email=t@t", "revert", "--no-edit", squashSha);

  const result = await removeNamedWorktree(p.ctx(), { branch: "feat/revert" });
  assert.equal(result.branch_deleted, false);
  assert.match(result.reason ?? "", /not fully merged/i);
});

test("merge targets fall back to origin/HEAD when the main checkout's HEAD is detached", async () => {
  const { p } = project();
  git(p.root, "branch", "-M", "main");
  const originDir = join(p.root, "..", `origin-${Math.random().toString(36).slice(2)}.git`);
  initRepo(originDir, { bare: true });
  execFileSync("git", ["-C", originDir, "symbolic-ref", "HEAD", "refs/heads/main"]);
  git(p.root, "remote", "add", "origin", originDir);
  git(p.root, "push", "-q", "origin", "main");
  git(p.root, "remote", "set-head", "origin", "-a");

  const out = await createWorktree(p.ctx(), { branch: "feat/detached" });
  writeFileSync(join(out.path, "a.txt"), "a");
  git(out.path, "add", "a.txt");
  git(out.path, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "a");

  // Fast-forward origin's main directly to feat/detached's commit (simulating a remote
  // merge the local main checkout never pulled), then fetch so origin/HEAD resolves to it.
  git(p.root, "push", "-q", "origin", "feat/detached:refs/heads/main");
  const oldMain = git(p.root, "rev-parse", "main");
  git(p.root, "fetch", "-q", "origin");
  git(p.root, "checkout", "-q", "--detach", oldMain);
  assert.equal(git(p.root, "rev-parse", "--abbrev-ref", "HEAD"), "HEAD");

  const result = await removeNamedWorktree(p.ctx(), { branch: "feat/detached" });
  assert.equal(result.branch_deleted, true);
  assert.equal(result.reason, undefined);
});

test("remove keeps an unmerged branch and reports git's refusal", async () => {
  const { p } = project();
  const out = await createWorktree(p.ctx(), { branch: "feat/x" });
  writeFileSync(join(out.path, "new.txt"), "new");
  git(out.path, "add", "new.txt");
  git(out.path, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "feature");
  const result = await removeNamedWorktree(p.ctx(), { branch: "feat/x" });
  assert.equal(result.branch_deleted, false);
  assert.match(result.reason ?? "", /not fully merged/i);
  assert.equal(existsSync(out.path), false);
  assert.equal(git(p.root, "show-ref", "--verify", "refs/heads/feat/x").length > 0, true);
});

test("remove rejects an unknown worktree", async () => {
  const { p } = project();
  await assert.rejects(removeNamedWorktree(p.ctx(), { branch: "feat/missing" }), /no worktree for branch feat\/missing/);
});

test("remove continues when closing the workspace throws", async () => {
  const { p } = project();
  const fake = fakeHerdr(join(p.root, "fake-herdr"));
  const mux = herdrMux({ env: p.ctx().env, store: p.store, runsDir: p.runsDir, bin: fake.bin });
  const ctx = p.ctx({ mux });
  const out = await createWorktree(ctx, { branch: "feat/x" });
  ctx.mux = { ...mux, async closeWorktree() { throw new Error("offline"); } };
  const result = await removeNamedWorktree(ctx, { branch: "feat/x" });
  assert.equal(result.removed, true);
  assert.equal(existsSync(out.path), false);
});

test("remove closes the workspace only after everything else is cleaned up", async () => {
  const { p } = project();
  const fake = fakeHerdr(join(p.root, "fake-herdr"));
  const mux = herdrMux({ env: p.ctx().env, store: p.store, runsDir: p.runsDir, bin: fake.bin });
  const ctx = p.ctx({ mux, ports: freePorts });
  const out = await createWorktree(ctx, { branch: "feat/x", services: ["web"] });
  assert.ok(out.ports?.web);
  assert.equal(ctx.store.ports.list("feat/x").length, 1);
  const branchExists = () => {
    try { git(p.root, "show-ref", "--verify", "--quiet", "refs/heads/feat/x"); return true; }
    catch { return false; }
  };
  let calls = 0;
  let snapshot: { pathGone: boolean; branchDeleted: boolean; muxStateGone: boolean; portsReleased: boolean } | undefined;
  ctx.mux = {
    ...mux,
    async closeWorktree() {
      calls++;
      snapshot = {
        pathGone: !existsSync(out.path),
        branchDeleted: !branchExists(),
        muxStateGone: ctx.store.muxState.get("worktree", out.path) === undefined,
        portsReleased: ctx.store.ports.list("feat/x").length === 0,
      };
      throw new Error("caller workspace is gone");
    },
  };
  const result = await removeNamedWorktree(ctx, { branch: "feat/x" });
  assert.equal(result.removed, true);
  assert.equal(calls, 1);
  assert.deepEqual(snapshot, { pathGone: true, branchDeleted: true, muxStateGone: true, portsReleased: true });
});

test("startWork reopen opens the workspace and starts a controller for an existing worktree", async () => {
  const { p } = issueProject();
  const first = await startWork(p.ctx(), { issue: "#42", branch: "feat/reopen", prompt: "work", mux: "none" });
  assert.equal(typeof first.controller, "object");
  await assert.rejects(startWork(p.ctx(), { branch: "feat/reopen", prompt: "work" }), /is used by refs\/heads\/feat\/reopen; pass reopen/);
  const fake = fakeHerdr(join(p.root, "fake-herdr"));
  const ctx = p.ctx({ mux: herdrMux({ env: p.ctx().env, store: p.store, runsDir: p.runsDir, bin: fake.bin }) });
  const out = await startWork(ctx, { branch: "feat/reopen", prompt: "resume work", reopen: true });
  assert.equal(out.controller, "started");
  assert.equal(out.path, first.path);
  assert.equal(out.reopened, true);
  assert.deepEqual(fake.calls()[0]?.argv.slice(0, 3), ["worktree", "open", "--path"]);
  const saved = JSON.parse(p.store.muxState.get("worktree", out.path)!);
  assert.equal(saved.mux, "herdr");
  assert.deepEqual(saved.ref, out.workspace);
  assert.equal(saved.issue, "#42");
  await until(() => p.calls("claude").length > 0);
  assert.match(p.calls("claude")[0]?.argv[0] ?? "", /^resume work/);
});

test("startWork reopen refuses a worktree path holding another branch", async () => {
  const { p } = project();
  const path = namedWorktreePath(p.root, "feat/other");
  git(p.root, "worktree", "add", "-b", "feat/elsewhere", path);
  await assert.rejects(startWork(p.ctx(), { branch: "feat/other", prompt: "x", reopen: true }), /is used by refs\/heads\/feat\/elsewhere/);
});

test("#309: relink repoints a worktree's saved issue through the tracker and keeps the rest", async () => {
  const { p, fake } = issueProject();
  fake.set({ issues: [...fake.state().issues, { id: 1043, number: 43, title: "Split task", body: "", state: "open", labels: [], type: null, html_url: "https://github.com/o/r/issues/43" }] });
  const created = await startWork(p.ctx(), { issue: "#42" });
  const before = JSON.parse(p.store.muxState.get("worktree", created.path)!);
  const out = await relinkWorktree(p.ctx(), { cwd: join(created.path), issue: "https://github.com/o/r/issues/43" });
  assert.deepEqual(out, { path: created.path, issue: "#43", previous: "#42" });
  assert.deepEqual(JSON.parse(p.store.muxState.get("worktree", created.path)!), { ...before, issue: "#43" });
});

test("#309: relink refuses a path that is not a Maestro worktree", async () => {
  const { p } = issueProject();
  await assert.rejects(relinkWorktree(p.ctx(), { cwd: p.root, issue: "#42" }), e => e instanceof UsageError && /no Maestro worktree/.test(e.message));
});

test("#309: relink refuses an issue the tracker cannot find and leaves the saved issue", async () => {
  const { p } = issueProject();
  const created = await startWork(p.ctx(), { issue: "#42" });
  await assert.rejects(relinkWorktree(p.ctx(), { cwd: created.path, issue: "#99" }));
  assert.equal(JSON.parse(p.store.muxState.get("worktree", created.path)!).issue, "#42");
});
