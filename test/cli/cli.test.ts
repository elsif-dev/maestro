import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { type FeatureAudit, RUN_ORDER, RUNS, auditWorld, expectedBeta, expectedComplete, runMaestro, seedBeta, seedComplete, seedRuns } from "../helpers/audit-fixture.ts";
import { commitInit, CONFIG, fixture, makeProject, seedFullCohort, until, type Project } from "../helpers/project.ts";
import { fakeCmux } from "../helpers/fake-cmux.ts";
import { fakeHerdr } from "../helpers/fake-herdr.ts";
import { fakeMcpWorker } from "../helpers/fake-mcp-worker.ts";
import { fakeGh } from "../helpers/fake-gh.ts";
import { initRepo } from "../helpers/git.ts";
import { GROK_PROBE_TIMEOUT_MS } from "../../src/budget/sources/grok.ts";
import { writePr } from "../../src/pr/state.ts";
import { cmuxMux } from "../../src/mux/cmux.ts";
import { isCommand, parseCommand, parseMux, USAGE } from "../../src/cli/args.ts";
import { buildCtx } from "../../src/cli/context.ts";
import { main } from "../../src/cli/main.ts";
import { openPage } from '../../src/serve/open.ts';
import { netProbe } from '../../src/ports/probe.ts';
import { withCoordination } from "../../src/worktree/coordination.ts";
import type { PortProbe } from "../../src/ports/probe.ts";
import { leaseDbPath } from "../../src/config/home.ts";
import { admit, openLease, type LeaseDeps } from "../../src/lease/db.ts";
import { bootId, procStart } from "../../src/runner/procs.ts";

const MAIN = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "cli", "main.ts");

const envs = new WeakMap<Project, Record<string, string>>();

const freePorts: PortProbe = { isFree: async () => true };

test("hidden serve host command parses its startup arguments", () => {
  assert.equal(isCommand("_serve-host"), true);
  assert.deepEqual(parseCommand("_serve-host", ["/tmp/maestro-state", "47991"]).positionals, ["/tmp/maestro-state", "47991"]);
});

test("session CLI documents kickoff and all prepare, finalize, summary, and cursor options", () => {
  assert.match(USAGE, /session kickoff \[--cursor C\]/);
  assert.match(USAGE, /wrapup --phase prepare/);
  assert.match(USAGE, /--session ID --prepare SEQ/);
  assert.match(USAGE, /--outcome/);
  assert.match(USAGE, /--outcomes-file/);
  assert.match(USAGE, /--cursor C/);
});

test("session CLI parser accepts kickoff cursor and bound finalize outcome options", () => {
  const kickoff = parseCommand("session", ["kickoff", "--cursor", "3"]);
  assert.deepEqual(kickoff.positionals, ["kickoff"]);
  assert.equal(kickoff.values.cursor, "3");
  const wrapup = parseCommand("session", ["wrapup", "--phase", "finalize", "--session", "8", "--prepare", "2", "--outcome", "/repo/wt/a=timeout", "--cursor", "c"]);
  assert.deepEqual(wrapup.positionals, ["wrapup"]);
  assert.equal(wrapup.values.phase, "finalize");
  assert.equal(wrapup.values.session, "8");
  assert.equal(wrapup.values.prepare, "2");
  assert.deepEqual(wrapup.values.outcome, ["/repo/wt/a=timeout"]);
});

test("session restart CLI accepts repeated branch filters, cursor, and JSON", () => {
  assert.match(USAGE, /session restart \[--branch BRANCH\]\.\.\. \[--cursor C\] \[--json\]/);
  const parsed = parseCommand("session", ["restart", "--branch", "feat/a", "--branch", "feat/b", "--cursor", "next", "--json"]);
  assert.deepEqual(parsed.positionals, ["restart"]);
  assert.deepEqual(parsed.values.branch, ["feat/a", "feat/b"]);
  assert.equal(parsed.values.cursor, "next");
  assert.equal(parsed.values.json, true);
  assert.throws(() => parseCommand("session", ["restart", "--branch", "feat/a", "--branch", "feat/a"]), /duplicate.*branch/i);
  assert.throws(() => parseCommand("session", ["restart", "--phase", "finalize"]), /unknown|not allowed|restart/i);
});

test("_sample rejects non-positive and non-numeric load thresholds", async () => {
  for (const threshold of ["0", "-1", "abc"]) {
    let stderr = "";
    const sink = new Writable({ write(chunk, _encoding, done) { stderr += String(chunk); done(); } });
    const code = await main(["_sample", `--load-threshold=${threshold}`], {
      cwd: process.cwd(), env: {}, stdout: sink, stderr: sink,
    });
    assert.equal(code, 2, `threshold ${threshold} should be a usage error`);
    assert.match(stderr, /--load-threshold must be a finite positive number/);
  }
});

test("session restart CLI JSON and human output retain per-controller reasons", async (t) => {
  const p = makeProject();
  commitInit(p.root);
  t.after(() => p.store.close());
  const json = await maestroWithPorts(p, ["session", "restart", "--json"]);
  assert.equal(json.code, 0, json.stderr);
  assert.ok(Array.isArray(json.json.restarted));
  assert.ok(Array.isArray(json.json.skipped));
  assert.ok(Array.isArray(json.json.failed));
  const human = await maestroWithPorts(p, ["session", "restart"]);
  assert.equal(human.code, 0, human.stderr);
  assert.match(human.stdout, /restarted|skipped|failed/i);
});

test("session CLI carries SAFE status through finalize into the summary document", async (t) => {
  const p = makeProject();
  commitInit(p.root);
  t.after(() => p.store.close());
  const path = join(p.root, ".maestro", "worktrees", "feat-a");
  const id = p.store.session.start({ mainSha: "abc", startedAt: Date.now() });
  const seq = p.store.session.storePrepare(id, [{ path, branch: "feat/a", status: "live" }]);
  const finalized = await maestroWithPorts(p, ["session", "wrapup", "--phase", "finalize", "--session", String(id), "--prepare", String(seq), "--outcome", `${path}=safe:ci=green: 3/3 passed`, "--json"]);
  assert.equal(finalized.code, 0, finalized.stderr);
  assert.deepEqual(p.store.session.outcomes(id)[path], { outcome: "safe", status: "ci=green: 3/3 passed" });
  const summary = await maestroWithPorts(p, ["session", "wrapup", "--phase", "summary", "--session", String(id), "--json"]);
  assert.equal(summary.code, 0, summary.stderr);
  assert.match(readFileSync(summary.json.docPath, "utf8"), /safe: ci=green: 3\/3 passed/);
  const outcomesFile = join(p.root, "outcomes.json");
  writeFileSync(outcomesFile, JSON.stringify({ [path]: { outcome: "safe", status: "second review" } }));
  const fromFile = await maestroWithPorts(p, ["session", "wrapup", "--phase", "finalize", "--session", String(id), "--prepare", String(seq), "--outcomes-file", outcomesFile, "--json"]);
  assert.equal(fromFile.code, 0, fromFile.stderr);
  assert.deepEqual(p.store.session.outcomes(id)[path], { outcome: "safe", status: "second review" });
});

test("session CLI rejects newline and CR in outcome status", async (t) => {
  const p = makeProject();
  t.after(() => p.store.close());
  for (const status of ["first\nsecond", "first\rsecond"]) {
    const result = await maestroWithPorts(p, ["session", "wrapup", "--phase", "finalize", "--session", "1", "--prepare", "1", "--outcome", `/wt/a=safe:${status}`, "--json"]);
    assert.equal(result.code, 2);
    assert.match(result.stderr, /bad outcome status/);
  }
});

test("session CLI and outcomes file reject HTML comment tokens in SAFE status", async (t) => {
  const p = makeProject();
  commitInit(p.root);
  t.after(() => p.store.close());
  const path = join(p.root, ".maestro", "worktrees", "feat-a");
  const id = p.store.session.start({ mainSha: "abc", startedAt: Date.now() });
  const seq = p.store.session.storePrepare(id, [{ path, branch: "feat/a", status: "live" }]);
  const file = join(p.root, "outcomes.json");
  for (const status of ["ready <!--", "ready -->", `ready <!-- maestro-session:${id} -->`]) {
    writeFileSync(file, JSON.stringify({ [path]: { outcome: "safe", status } }));
    for (const args of [["--outcome", `${path}=safe:${status}`], ["--outcomes-file", file]]) {
      const result = await maestroWithPorts(p, ["session", "wrapup", "--phase", "finalize", "--session", String(id), "--prepare", String(seq), ...args, "--json"]);
      assert.equal(result.code, 2, result.stderr);
      assert.match(result.stderr, /outcome status.*HTML comment/i);
      assert.deepEqual(p.store.session.outcomes(id), {});
    }
  }
});

test("serve CLI prints start and stop JSON", async (t) => {
  const p = makeProject();
  commitInit(p.root);
  const root = join(p.root, "serve-cli");
  const { execFileSync } = await import("node:child_process");
  execFileSync("git", ["-C", p.root, "worktree", "add", "-qb", "feat/serve-cli", root]);
  t.after(async () => {
    await maestroWithPorts(p, ["serve", "--stop"], root);
    p.store.close();
  });
  const first = await maestroWithPorts(p, ["serve"], root);
  assert.equal(first.code, 0, first.stderr);
  assert.deepEqual(Object.keys(first.json).sort(), ["pid", "port", "started", "url"]);
  assert.equal(first.json.started, true);
  const second = await maestroWithPorts(p, ["serve"], root);
  assert.equal(second.code, 0, second.stderr);
  assert.equal(second.json.started, false);
  assert.equal(second.json.pid, first.json.pid);
  const stopped = await maestroWithPorts(p, ["serve", "--stop"], root);
  assert.equal(stopped.code, 0, stopped.stderr);
  assert.deepEqual(stopped.json, { stopped: true });
});

test("serve --stop --json includes proxyStopped", async () => {
  const p = makeProject();
  try {
    const stopped = await maestroWithPorts(p, ["serve", "--stop", "--json"]);
    assert.equal(stopped.code, 0, stopped.stderr);
    assert.equal(typeof stopped.json.proxyStopped, "boolean");
    assert.deepEqual(stopped.json, { stopped: false, proxyStopped: false });
  } finally { p.store.close(); }
});

test("start registers docs with no mux", async () => {
  const p = makeProject();
  commitInit(p.root);
  try {
    const started = await maestroWithPorts(p, ["start", "feat/serve-result", "--prompt", "hello", "--mux", "none"]);
    assert.equal(started.code, 0, started.stderr);
    assert.deepEqual(started.json.serve, { url: `http://127.0.0.1:${started.json.ports.maestro}`, port: started.json.ports.maestro });
  } finally { p.store.close(); }
});

test("serve usage documents foreground mode", () => {
  assert.match(USAGE, /--foreground/);
});

test("S9 CLI documents explicit shared host restart and deprecated foreground registration", () => {
  assert.match(USAGE, /serve[^\n]*--restart-host/);
  assert.match(USAGE, /--foreground[^\n]*(?:deprecated|register)|(?:deprecated|register)[^\n]*--foreground/i);
});

test("serve --restart-host reports settled registrations", async () => {
  const p = makeProject();
  commitInit(p.root);
  try {
    const started = await maestroWithPorts(p, ["start", "feat/restart-report", "--prompt", "work", "--mux", "none"]);
    assert.equal(started.code, 0, started.stderr);
    const restarted = await maestroWithPorts(p, ["serve", "--restart-host", "--json"]);
    assert.equal(restarted.code, 0, restarted.stderr);
    assert.deepEqual(restarted.json, { restarted: true, registrations: 1, failed: {} });
    assert.equal((await p.serveHost.registrations()).length, 1);
  } finally { p.store.close(); }
});

test('open CLI accepts path, raw URL, and ref forms with the same result fields', async (t) => {
  const p = makeProject(CONFIG + '\nopen: false\ndocs_paths: ["docs/**"]\n');
  mkdirSync(join(p.root, 'docs'), { recursive: true });
  mkdirSync(join(p.root, '.maestro/docs/prd'), { recursive: true });
  writeFileSync(join(p.root, 'docs/setup.md'), '# Setup');
  writeFileSync(join(p.root, '.maestro/docs/prd/2026-01-01-shop.md'), '# Shop');
  commitInit(p.root);
  let started = false;
  t.after(async () => { if (started) await maestroWithPorts(p, ['serve', '--stop']); p.store.close(); });
  const path = await maestroWithPorts(p, ['open', 'docs/setup.md']);
  started = path.code === 0;
  assert.equal(path.code, 0, path.stderr);
  assert.match(path.stdout, /\/docs-repo\/docs\/setup\.md/);
  assert.match(path.stdout, /"opened":false/);
  const raw = await maestroWithPorts(p, ['open', 'http://127.0.0.1:65530/doc?x=1#top']);
  assert.equal(raw.code, 0, raw.stderr);
  assert.match(raw.stdout, /http:\/\/127\.0\.0\.1:65530\/doc\?x=1#top/);
  assert.match(raw.stdout, /"opened":false/);
  const ref = await maestroWithPorts(p, ['open', '--ref', 'shop', '--kind', 'prd']);
  assert.equal(ref.code, 0, ref.stderr);
  assert.match(ref.stdout, /\/docs\/prd\/2026-01-01-shop\.md/);
  assert.match(ref.stdout, /"opened":false/);
});

test('open CLI uses an injected fake opener and reports browser results for every target form', async (t) => {
  const p = makeProject(CONFIG + '\ndocs_paths: ["docs/**"]\n');
  mkdirSync(join(p.root, 'docs'), { recursive: true });
  mkdirSync(join(p.root, '.maestro/docs/prd'), { recursive: true });
  writeFileSync(join(p.root, 'docs/setup.md'), '# Setup');
  writeFileSync(join(p.root, '.maestro/docs/prd/2026-01-01-shop.md'), '# Shop');
  commitInit(p.root);
  t.after(async () => { await maestroWithPorts(p, ['serve', '--stop']); p.store.close(); });
  const opened: string[] = [];
  const openDeps = { opener: async (url: string) => { opened.push(url); return true; }, hasDisplay: true };
  for (const [args, suffix] of [
    [['open', 'docs/setup.md'], '/docs-repo/docs/setup.md'],
    [['open', 'http://127.0.0.1:65530/doc'], 'http://127.0.0.1:65530/doc'],
    [['open', '--ref', 'shop', '--kind', 'prd'], '/docs/prd/2026-01-01-shop.md'],
  ] as const) {
    const out = await maestroWithPorts(p, [...args], p.root, openDeps);
    assert.equal(out.code, 0, out.stderr);
    assert.ok(out.stdout.includes(suffix), out.stdout);
    assert.match(out.stdout, /"opened":true/);
    assert.match(out.stdout, /"via":"browser"/);
  }
  assert.equal(opened.length, 3);
  assert.match(opened[0]!, /\/docs-repo\/docs\/setup\.md$/);
  assert.equal(opened[1], 'http://127.0.0.1:65530/doc');
  assert.match(opened[2]!, /\/docs\/prd\/2026-01-01-shop\.md$/);
});

test('CLI usage documents the open command and its ref form', () => {
  assert.match(USAGE, /open <path\|url>/);
  assert.match(USAGE, /open [^\n]*--kind KIND \[--ref REF\]/);
});

test('open CLI app flags return the same proxy result fields as direct openPage', async (t) => {
  const p = makeProject(CONFIG + '\nservices:\n  app: 5173\n');
  commitInit(p.root);
  const cwd = join(p.root, 'linked');
  execFileSync('git', ['-C', p.root, 'worktree', 'add', '-qb', 'feat/cli-app-open', cwd]);
  t.after(async () => { await maestroWithPorts(p, ['serve', '--stop'], cwd); p.store.close(); });
  const opened: string[] = [];
  const opener = async (url: string) => { opened.push(url); return true; };
  const openDeps = { opener, hasDisplay: true };
  const service = await maestroWithPorts(p, ['open', '--app-service', 'app', '--app-path', '/demo', '--app-slug', 'cli-app'], cwd, openDeps);
  assert.equal(service.code, 0, service.stderr);
  const ctx = p.ctx({ self: [process.execPath, MAIN], ports: netProbe });
  const direct = await openPage({ ctx, cwd, ...openDeps }, { app: { service: 'app', path: '/demo', slug: 'cli-app' } });
  assert.deepEqual(service.json, direct);
  const proxy = new URL(direct.url).origin;
  assert.equal(direct.url, `${proxy}/demo`);
  const appPort = ctx.store.ports.list('feat/cli-app-open').find((row) => row.service === 'app')!.port;
  assert.notEqual(proxy, `http://127.0.0.1:${appPort}`);
  const explicit = await maestroWithPorts(p, ['open', '--app-port', String(appPort), '--app-path', '/demo', '--app-slug', 'cli-app'], cwd, openDeps);
  assert.equal(explicit.code, 0, explicit.stderr);
  assert.deepEqual(explicit.json, direct);
  assert.deepEqual(opened, [direct.url, direct.url, direct.url]);
});

test('CLI usage documents both app selectors and their optional path and slug', () => {
  assert.match(USAGE, /--app-service NAME\|--app-port N/);
  assert.match(USAGE, /--app-path P/);
  assert.match(USAGE, /--app-slug S/);
});

test('open CLI resolves a standalone task ref through the tracker and an omitted ref against the current branch', async (t) => {
  const p = makeProject(CONFIG + '\nissue_tracker: {kind: github, repo: o/r}\n');
  const folder = join(p.root, '.maestro/docs/features/tasks/T66-cli-demo-task');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'plan.md'), '# Plan\n**Status:** Approved\n');
  commitInit(p.root);
  const gh = fakeGh(join(p.root, 'ghbin'), { issues: [{ id: 1066, number: 66, title: 'CLI demo task', body: 'Spec', state: 'open', labels: [], type: 'task', html_url: 'https://github.com/o/r/issues/66' }] });
  p.ctx().env.PATH = `${dirname(gh.bin)}:${p.ctx().env.PATH}`;
  const cwd = join(p.root, 'linked');
  execFileSync('git', ['-C', p.root, 'worktree', 'add', '-qb', 'feat/tasks-t66-cli-demo-task', cwd]);
  t.after(async () => { await maestroWithPorts(p, ['serve', '--stop'], cwd); p.store.close(); });
  const opened: string[] = [];
  const openDeps = { opener: async (url: string) => { opened.push(url); return true; }, hasDisplay: true };
  const task = await maestroWithPorts(p, ['open', '--ref', 'T66', '--kind', 'plan'], cwd, openDeps);
  assert.equal(task.code, 0, task.stderr);
  assert.match(task.stdout, /\/docs\/features\/tasks\/T66-cli-demo-task\/plan\.md/);
  const omitted = await maestroWithPorts(p, ['open', '--kind', 'plan'], cwd, openDeps);
  assert.equal(omitted.code, 0, omitted.stderr);
  assert.equal(omitted.json.url, task.json.url);
});

test('open CLI rejects a kind requiring --ref when --ref is missing', async (t) => {
  const p = makeProject(CONFIG + '\ndocs_paths: ["docs/**"]\n');
  commitInit(p.root);
  t.after(() => { p.store.close(); });
  const result = await maestroWithPorts(p, ['open', '--kind', 'ux']);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /give exactly one of path or URL, --kind/);
});

async function maestroWithPorts(p: Project, args: string[], cwd = p.root, openDeps?: { opener: (url: string) => Promise<boolean>; hasDisplay: boolean }): Promise<Out> {
  let stdout = "";
  let stderr = "";
  const stream = (write: (s: string) => void) => new Writable({ write(chunk, _encoding, done) { write(chunk.toString()); done(); } });
  const code = await main(args, {
    cwd, env: p.ctx().env, ports: freePorts, serveHost: p.serveHost, ...openDeps,
    stdout: stream((s) => { stdout += s; }),
    stderr: stream((s) => { stderr += s; }),
  });
  let json: any;
  try { json = JSON.parse(stdout); } catch { json = undefined; }
  return { code, stdout, stderr, json };
}

test("S15: maestro features lists every registered toggle with value, source and json round-trip", async () => {
  const p = makeProject();
  const text = await maestroWithPorts(p, ["features"]);
  assert.equal(text.code, 0, text.stderr);
  assert.match(text.stdout, /merge_queue:\s*on\s*\(default\)/);
  assert.match(text.stdout, /auto_merge:\s*on\s*\(default\)/);
  const asJson = await maestroWithPorts(p, ["features", "--json"]);
  assert.equal(asJson.code, 0, asJson.stderr);
  assert.ok(Array.isArray(asJson.json?.features), JSON.stringify(asJson.json));
  const byName = Object.fromEntries((asJson.json.features as { name: string; value: boolean; source: string }[]).map(f => [f.name, f]));
  assert.deepEqual(byName.merge_queue, { name: "merge_queue", value: true, source: "default" });
  assert.deepEqual(byName.auto_merge, { name: "auto_merge", value: true, source: "default" });
});

test("CLI context carries an injected port probe", () => {
  const p = makeProject();
  const ctx = buildCtx(p.root, p.ctx().env, "none", freePorts, { mcpDaemon: false });
  try { assert.equal(ctx.ports, freePorts); assert.equal(ctx.mcpDaemon, undefined); }
  finally { ctx.store.close(); }
});

test("start accepts an issue without branch or prompt and keeps old requirements without one", async () => {
  const p = makeProject(CONFIG.replace("multiplexer: none\n", "multiplexer: none\nissue_tracker: {kind: github, repo: o/r}\n"));
  commitInit(p.root);
  const gh = fakeGh(join(p.root, "ghbin"), { issues: [{ id: 1007, number: 7, title: "Build form", body: "Spec", state: "open", labels: [], type: "Feature", html_url: "https://github.com/o/r/issues/7" }] });
  p.ctx().env.PATH = `${dirname(gh.bin)}:${p.ctx().env.PATH}`;
  const started = await maestroWithPorts(p, ["start", "--issue", "#7"]);
  assert.equal(started.code, 0, started.stderr);
  assert.equal(started.json.branch, "feat/7-build-form");
  assert.equal(started.json.issue.claimed, true);
  assert.deepEqual(gh.state().issues[0]?.assignees, ["me"]);
  const missing = await maestroWithPorts(p, ["start"]);
  assert.equal(missing.code, 2);
  const noPrompt = await maestroWithPorts(p, ["start", "feat/manual"]);
  assert.equal(noPrompt.code, 2);
});

test("start --issue with --prompt - reads stdin", async () => {
  const p = makeProject(CONFIG.replace("multiplexer: none\n", "multiplexer: none\nissue_tracker: {kind: github, repo: o/r}\n"));
  commitInit(p.root);
  const gh = fakeGh(join(p.root, "ghbin"), { issues: [{ id: 1042, number: 42, title: "Repair login", body: "Spec", state: "open", labels: [], type: "Bug", html_url: "https://github.com/o/r/issues/42" }] });
  let stdout = "", stderr = "";
  const stream = (write: (value: string) => void) => new Writable({ write(chunk, _encoding, done) { write(String(chunk)); done(); } });
  const code = await main(["start", "--issue", "42", "--prompt", "-"], {
    cwd: p.root, env: { ...p.ctx().env, PATH: `${dirname(gh.bin)}:${p.ctx().env.PATH}` },
    serveHost: p.serveHost, ports: freePorts, stdin: Readable.from(["stdin issue prompt"]),
    stdout: stream((value) => { stdout += value; }), stderr: stream((value) => { stderr += value; }),
  });
  const out = { code, stdout, stderr, json: JSON.parse(stdout) };
  assert.equal(out.code, 0, out.stderr);
  assert.equal(out.json.branch, "fix/42-repair-login");
  assert.equal(readFileSync(join(p.runsDir, "start-fix-42-repair-login.prompt.md"), "utf8"), withCoordination("stdin issue prompt"));
});

test("ports prints JSON and shell exports, and start accepts repeatable services", async () => {
  const p = makeProject(CONFIG.replace("multiplexer: none\n", "multiplexer: none\nservices:\n  web: 3000\n"));
  commitInit(p.root);
  const started = await maestroWithPorts(p, ["start", "feat/cli-ports", "--service", "web", "--service", "api", "--prompt", "hi"]);
  assert.equal(started.code, 0, started.stderr);
  assert.equal(typeof started.json.ports.web, "number");
  assert.equal(typeof started.json.ports.api, "number");
  const json = await maestroWithPorts(p, ["ports", "web", "--branch", "feat/cli-ports"]);
  assert.equal(json.code, 0, json.stderr);
  assert.equal(json.json.ports.web, started.json.ports.web);
  const env = await maestroWithPorts(p, ["ports", "--branch", "feat/cli-ports", "--env"]);
  assert.equal(env.code, 0, env.stderr);
  assert.match(env.stdout, new RegExp(`export WEB_PORT=${started.json.ports.web}\\n`));
});

test("ports from a linked worktree use that branch and write its env file", async () => {
  const p = makeProject(CONFIG.replace("multiplexer: none\n", "multiplexer: none\nservices:\n  web: 3000\n"));
  commitInit(p.root);
  const started = await maestroWithPorts(p, ["start", "feat/linked-ports", "--prompt", "hi"]);
  assert.equal(started.code, 0, started.stderr);
  const out = await maestroWithPorts(p, ["ports"], started.json.path);
  assert.equal(out.code, 0, out.stderr);
  assert.equal(out.json.branch, "feat/linked-ports");
  assert.equal(out.json.path, started.json.path);
  assert.deepEqual(out.json.ports, started.json.ports);
  assert.equal(out.json.env_file, join(started.json.path, ".env.worktree"));
  assert.match(readFileSync(out.json.env_file, "utf8"), new RegExp(`WEB_PORT=${out.json.ports.web}\\n`));
});

test("_agent-event forwards a herdr event and subagent notice", async () => {
  const p = makeProject();
  const fake = fakeHerdr(join(p.root, "herdrbin"));
  const env = { ...p.ctx().env, PATH: `${dirname(fake.bin)}:${p.ctx().env.PATH}` };
  const created = spawnSync(fake.bin, ["workspace", "create", "--label", "maestro", "--cwd", p.root], { env, encoding: "utf8" });
  assert.equal(created.status, 0, created.stderr);
  const pane = JSON.parse(created.stdout).result.root_pane;
  p.store.insertRun({ id: "r", role: "explorer", requested_tier: "free-cloud", label: "", tags: {}, brief_path: "b", checkout: p.root, cwd: p.root, timeout_s: 60, deadline_at: Date.now()+60000, created_at: Date.now(), status: "running" });
  p.store.insertAttempt({ run_id: "r", n: 1, tier: "free-cloud", runtime: "opencode", model: "m", argv: [], env: {}, mux: "herdr", pane_ref: { session: null, workspace: pane.workspace_id, tab: pane.tab_id, pane: pane.pane_id, terminal: pane.terminal_id }, log_path: "l" });
  const event = await maestro(p, ["_agent-event", "r/1", "UserPromptSubmit"], { env });
  const subagent = await maestro(p, ["_agent-event", "r/1", "SubagentStart", "--detail", "Explore"], { env });
  assert.deepEqual([event.code, subagent.code], [0, 0]);
  assert.equal(fake.state().agents[pane.terminal_id]?.state, "working");
  assert.deepEqual(fake.state().notifications, [{ title: "maestro: explorer spawned a subagent", body: "Explore", sound: "done" }]);
});

test("parseMux accepts herdr and lists it in errors and usage", () => {
  assert.equal(parseMux("herdr"), "herdr");
  assert.throws(() => parseMux("x"), /use none, cmux or herdr/);
  assert.match(USAGE, /--mux none\|cmux\|herdr/);
});

test("USAGE lists pr rerun", () => {
  assert.match(USAGE, /pr rerun <check>/);
  assert.match(USAGE, /pr merge \[--dry-run\] \[--user-requested\] \[--json\]/);
});

test("#309: USAGE lists issue relink", () => {
  assert.match(USAGE, /issue relink \[--worktree PATH\] REF/);
});

test("_agent-event emits the native event and a subagent notice; ten concurrent hooks all finish", async () => {
  const p = makeProject();
  const fake = fakeCmux(join(p.root, "cmuxbin"));
  const runtimeDir = join(p.root, "cmux-runtime");
  mkdirSync(join(runtimeDir, `cmux-tui-${process.getuid!()}`), { recursive: true });
  writeFileSync(join(runtimeDir, `cmux-tui-${process.getuid!()}`, "maestro.sock"), "");
  const env = { ...p.ctx().env, PATH: `${dirname(fake.bin)}:${p.ctx().env.PATH}`, XDG_RUNTIME_DIR: runtimeDir, TERM: "xterm" };
  const mux = cmuxMux({ env, store: p.store, session: "maestro" });
  p.store.insertRun({ id: "r", role: "explorer", requested_tier: "free-cloud", label: "", tags: {}, brief_path: "b", checkout: p.root, cwd: p.root, timeout_s: 60, deadline_at: Date.now()+60000, created_at: Date.now(), status: "running" });
  p.store.insertAttempt({ run_id: "r", n: 1, tier: "free-cloud", runtime: "opencode", model: "m", argv: [], env: {}, mux: "cmux", log_path: "l", launched_at: Date.now() });
  const ref = await mux.host({ runId: "r", n: 1, argv: ["sleep", "3600"], cwd: p.root, env, label: "explorer@free-cloud: " });
  p.store.casAttempt("r", 1, { pane_ref: undefined }, { pane_ref: ref });
  try {
    const events = await Promise.all(Array.from({ length: 10 }, () => maestro(p, ["_agent-event", "r/1", "SubagentStart", "--detail", "Explore"], { env })));
    for (const e of events) assert.deepEqual([e.code, e.stdout, e.stderr], [0, "", ""]);
    assert.equal(fake.state().notifications.length, 10);
    assert.deepEqual(fake.state().notifications[0] && { title: fake.state().notifications[0]!.title, body: fake.state().notifications[0]!.body, level: fake.state().notifications[0]!.level },
      { title: "maestro: explorer spawned a subagent", body: "Explore", level: "info" });
    assert.equal(fake.state().agents[(ref as { surface: string }).surface]?.extra?.agent, "opencode");
    const missing = await maestro(p, ["_agent-event", "missing/1", "SubagentStart"], { env });
    assert.deepEqual([missing.code, missing.stdout, missing.stderr], [0, "", ""]);
  } finally { await mux.close(ref); }
});

test("_agent-event sends the subagent notice while the native event is delayed", async () => {
  const p = makeProject();
  const release = join(p.root, "agent-event-release");
  const fake = fakeCmux(join(p.root, "cmuxbin"), { agentEventGate: release });
  const runtimeDir = join(p.root, "cmux-runtime");
  mkdirSync(join(runtimeDir, `cmux-tui-${process.getuid!()}`), { recursive: true });
  writeFileSync(join(runtimeDir, `cmux-tui-${process.getuid!()}`, "maestro.sock"), "");
  const env = { ...p.ctx().env, PATH: `${dirname(fake.bin)}:${p.ctx().env.PATH}`, XDG_RUNTIME_DIR: runtimeDir, TERM: "xterm" };
  const mux = cmuxMux({ env, store: p.store, session: "maestro" });
  p.store.insertRun({ id: "r", role: "explorer", requested_tier: "free-cloud", label: "", tags: {}, brief_path: "b", checkout: p.root, cwd: p.root, timeout_s: 60, deadline_at: Date.now()+60000, created_at: Date.now(), status: "running" });
  p.store.insertAttempt({ run_id: "r", n: 1, tier: "free-cloud", runtime: "opencode", model: "m", argv: [], env: {}, mux: "cmux", log_path: "l", launched_at: Date.now() });
  const ref = await mux.host({ runId: "r", n: 1, argv: ["sleep", "3600"], cwd: p.root, env, label: "explorer@free-cloud: " });
  p.store.casAttempt("r", 1, { pane_ref: undefined }, { pane_ref: ref });
  try {
    const emits = () => readFileSync(join(p.root, "cmuxbin", "state.json.calls"), "utf8").split("\n")
      .filter((line) => line && (JSON.parse(line) as { argv: string[] }).argv.includes("emit")).length;
    const pending = maestro(p, ["_agent-event", "r/1", "SubagentStart", "--detail", "Explore"], { env });
    // The native event blocks until released, so the notice must land without waiting for it.
    await until(() => fake.state().notifications.length === 1);
    assert.equal(emits(), 0, "the native event was recorded before its release");
    writeFileSync(release, "");
    assert.deepEqual([(await pending).code, fake.state().notifications[0]?.body, emits()], [0, "Explore", 1]);
  } finally { writeFileSync(release, ""); await mux.close(ref); }
});

test("_agent-event with the none mux has no output or notification", async () => {
  const p = makeProject();
  p.store.insertRun({ id: "r", role: "explorer", requested_tier: "free-cloud", label: "", tags: {}, brief_path: "b", checkout: p.root, cwd: p.root, timeout_s: 60, deadline_at: Date.now()+60000, created_at: Date.now(), status: "running" });
  p.store.insertAttempt({ run_id: "r", n: 1, tier: "free-cloud", runtime: "opencode", model: "m", argv: [], env: {}, mux: "none", pane_ref: { runId: "r", n: 1 }, log_path: "l" });
  const out = await maestro(p, ["_agent-event", "r/1", "SubagentStart", "--detail", "Explore"]);
  assert.deepEqual([out.code, out.stdout, out.stderr], [0, "", ""]);
});

test("_agent-event reads agent_type from hook stdin without interpreting shell payload", async () => {
  const p = makeProject();
  const fake = fakeCmux(join(p.root, "cmuxbin"));
  const runtimeDir = join(p.root, "cmux-runtime");
  mkdirSync(join(runtimeDir, `cmux-tui-${process.getuid!()}`), { recursive: true });
  writeFileSync(join(runtimeDir, `cmux-tui-${process.getuid!()}`, "maestro.sock"), "");
  const env = { ...p.ctx().env, PATH: `${dirname(fake.bin)}:${p.ctx().env.PATH}`, XDG_RUNTIME_DIR: runtimeDir, TERM: "xterm" };
  const mux = cmuxMux({ env, store: p.store, session: "maestro" });
  p.store.insertRun({ id: "r", role: "explorer", requested_tier: "free-cloud", label: "", tags: {}, brief_path: "b", checkout: p.root, cwd: p.root, timeout_s: 60, deadline_at: Date.now()+60000, created_at: Date.now(), status: "running" });
  p.store.insertAttempt({ run_id: "r", n: 1, tier: "free-cloud", runtime: "grok", model: "m", argv: [], env: {}, mux: "cmux", log_path: "l", launched_at: Date.now() });
  const ref = await mux.host({ runId: "r", n: 1, argv: ["sleep", "3600"], cwd: p.root, env, label: "explorer@free-cloud: " });
  p.store.casAttempt("r", 1, { pane_ref: undefined }, { pane_ref: ref });
  try {
    for (const agent of ['"; rm -rf ~ #', "$(touch /tmp/pwn)", "line one\nline two"]) {
      const out = await maestro(p, ["_agent-event", "r/1", "SubagentStart", "--detail-from-stdin"], { env, stdin: JSON.stringify({ agent_type: agent }) });
      assert.deepEqual([out.code, out.stdout, out.stderr], [0, "", ""]);
    }
    const grok = await maestro(p, ["_agent-event", "r/1", "SubagentStart", "--detail-from-stdin"],
      { env, stdin: JSON.stringify({ subagentType: "general-purpose" }) });
    assert.deepEqual([grok.code, grok.stdout, grok.stderr], [0, "", ""]);
    for (const stdin of ["", "{broken", "{}"] ) {
      const out = await maestro(p, ["_agent-event", "r/1", "SubagentStart", "--detail-from-stdin"], { env, stdin });
      assert.deepEqual([out.code, out.stdout, out.stderr], [0, "", ""]);
    }
    assert.deepEqual(fake.state().notifications.map((n) => n.body),
      ['"; rm -rf ~ #', "$(touch /tmp/pwn)", "line one", "general-purpose", "", "", ""]);
  } finally { await mux.close(ref); }
});

type Out = { code: number | null; stdout: string; stderr: string; json: any };

test("issue CLI comments and replaces or clears assignees", async () => {
  const p = makeProject();
  const gh = fakeGh(join(p.root, "ghbin"), {
    issues: [{ id: 1001, number: 1, title: "T", body: "B", state: "open", labels: [], type: null, html_url: "https://github.com/o/r/issues/1" }],
    nextNumber: 2,
  });
  appendFileSync(join(p.root, ".maestro", "config.yml"), "issue_tracker: {kind: github, repo: o/r}\n");
  const env = { PATH: `${dirname(gh.bin)}:${p.ctx().env.PATH}` };
  const run = (args: string[]) => maestro(p, ["issue", ...args], { env });
  assert.deepEqual((await run(["comment", "1", "--body-text", "hi"])).json, { ok: true });
  assert.deepEqual(gh.state().issues[0]?.comments, ["hi"]);
  assert.equal((await run(["comment", "1"])).code, 2);
  const assigned = await run(["update", "1", "--assignee", "@me"]);
  assert.equal(assigned.code, 0, assigned.stderr);
  assert.deepEqual(assigned.json.assignees, ["me"]);
  const cleared = await run(["update", "1", "--no-assignees"]);
  assert.equal(cleared.code, 0, cleared.stderr);
  assert.deepEqual(cleared.json.assignees, []);
  assert.equal((await run(["update", "1", "--assignee", "x", "--no-assignees"])).code, 2);
});

test("issue CLI relationships and linked create", async () => {
  const p = makeProject();
  const issue = (number: number, kind: string) => ({ id: number + 1000, number, title: `issue ${number}`, body: "body", state: "open", labels: [`type:${kind}`], type: null, html_url: `https://github.com/o/r/issues/${number}` });
  const gh = fakeGh(join(p.root, "ghbin"), {
    labels: ["epic", "feature", "task"].map(name => ({ name: `type:${name}`, color: "123456", description: "" })),
    issues: [issue(1, "epic"), issue(2, "feature"), issue(3, "task"), issue(5, "task")], nextNumber: 6,
  });
  appendFileSync(join(p.root, ".maestro", "config.yml"), "issue_tracker: {kind: github, repo: o/r}\n");
  const env = { PATH: `${dirname(gh.bin)}:${p.ctx().env.PATH}` };
  const run = (args: string[]) => maestro(p, ["issue", ...args], { env });
  assert.equal((await run(["link", "2", "--parent", "1"])).code, 0);
  assert.equal((await run(["relations", "2"])).json.parent.ref, "#1");
  assert.deepEqual((await run(["link", "5", "--blocks", "3"])).json, { ok: true });
  assert.deepEqual((await run(["unlink", "3", "--blocked-by", "5"])).json, { ok: true });
  assert.deepEqual((await run(["relations", "3"])).json.blockedBy, []);
  for (const args of [["link", "2"], ["link", "2", "--parent", "1", "--blocks", "3"], ["link", "2", "--blocked-by", "3", "--blocked-by", "5"], ["relations"]]) {
    assert.equal((await run(args)).code, 2, args.join(" "));
  }
  const bad = await run(["link", "1", "--parent", "2"]);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /cannot sit under/);
  const created = await run(["create", "--kind", "task", "--title", "T", "--body-text", "B", "--parent", "2", "--blocked-by", "5"]);
  assert.equal(created.code, 0, created.stderr);
  const links = await run(["relations", created.json.ref]);
  assert.equal(links.json.parent.ref, "#2");
  assert.equal(links.json.blockedBy[0].ref, "#5");
});

test("issue CLI round-trip and usage/errors", async () => {
  const p = makeProject();
  const gh = fakeGh(join(p.root, "ghbin"));
  appendFileSync(join(p.root, ".maestro", "config.yml"), "issue_tracker: {kind: github, repo: o/r}\n");
  const env = { PATH: `${dirname(gh.bin)}:${p.ctx().env.PATH}` };
  const run = (args: string[]) => maestro(p, ["issue", ...args], { env });
  const detect = await run(["detect"]);
  assert.equal(detect.code, 0, detect.stderr);
  assert.equal(detect.json.length, 4);
  const missing = await run(["create", "--kind", "epic", "--title", "T", "--body-text", "B"]);
  assert.equal(missing.code, 1, missing.stderr);
  assert.match(missing.stderr, /maestro issue setup/);
  assert.doesNotMatch(missing.stderr, /TrackerError:/);
  const setup = await run(["setup"]);
  assert.equal(setup.code, 0, setup.stderr);
  assert.equal(setup.json.length, 4);
  const created = await run(["create", "--kind", "bug", "--title", "T", "--body-text", "B", "--severity", "2", "--priority", "2"]);
  assert.equal(created.code, 0, created.stderr);
  assert.equal(created.json.priority, 2);
  const ref = created.json.ref;
  assert.match(ref, /^#\d+$/);
  const got = await run(["get", ref]);
  assert.equal(got.json.severity, 2);
  const unusedFlag = await run(["get", "1", "--state", "closed"]);
  assert.equal(unusedFlag.code, 2, unusedFlag.stderr);
  assert.match(unusedFlag.stderr, /--state/);
  const updated = await run(["update", ref, "--severity", "none", "--priority", "none"]);
  assert.equal(updated.code, 0, updated.stderr);
  assert.equal(updated.json.severity, null);
  assert.equal(updated.json.priority, null);
  const badPriority = await run(["create", "--kind", "bug", "--title", "T", "--body-text", "B", "--priority", "5"]);
  assert.equal(badPriority.code, 2);
  assert.match(badPriority.stderr, /bad --priority 5; use 0, 1, 2, 3/);
  const search = await run(["search", "T", "--state", "all", "--limit", "5"]);
  assert.equal(search.code, 0, search.stderr);
  assert.ok(search.json.some((item: { ref: string }) => item.ref === ref));
  for (const args of [["frob"], ["create", "--kind", "story", "--title", "T", "--body-text", "B"], ["create", "--kind", "bug", "--title", "T", "--body-text", "B", "--severity", "4"], ["search", "T", "--state", "pending"]]) {
    assert.equal((await run(args)).code, 2, args.join(" "));
  }
  gh.set({ loggedOut: true });
  const unavailable = await run(["get", ref]);
  assert.equal(unavailable.code, 1);
  assert.doesNotMatch(unavailable.stderr, /TrackerUnavailable:/);
  const configPath = join(p.root, ".maestro", "config.yml");
  writeFileSync(configPath, readFileSync(configPath, "utf8").replace("issue_tracker: {kind: github, repo: o/r}", "issue_tracker: {kind: none}"));
  const off = await run(["detect"]);
  assert.equal(off.code, 1, off.stderr);
  assert.match(off.stderr, /issue tracking is off/);
});

test("pr merge --dry-run --json prints the gate result", async t => {
  const p = makeProject(CONFIG + "issue_tracker: {kind: github, repo: o/r}\n");
  t.after(() => p.store.close());
  const head = commitInit(p.root);
  const fake = fakeGh(join(p.root, "ghbin"), { pulls: [{ number: 1, head: "main", base: "main", title: "test", body: "", state: "open", merged: false, sha: head }] });
  writePr(p.store, p.root, { number: 1, url: "https://github.com/o/r/pull/1", branch: "main", base: head, rounds: 0, reruns: {} });
  const out = await maestro(p, ["pr", "merge", "--dry-run", "--json"], { env: { PATH: `${dirname(fake.bin)}:${p.ctx().env.PATH}` } });
  assert.equal(out.code, 0, out.stderr);
  assert.ok(Array.isArray(out.json.gates));
  assert.equal(out.json.merged, false);
});

test("pr merge prints one line per gate and a final merge status", async t => {
  const p = makeProject(CONFIG + "issue_tracker: {kind: github, repo: o/r}\n");
  t.after(() => p.store.close());
  const head = commitInit(p.root);
  const tree = execFileSync("git", ["-C", p.root, "rev-parse", "HEAD^{tree}"], { encoding: "utf8" }).trim();
  const fake = fakeGh(join(p.root, "ghbin"), { pulls: [{ number: 1, head: "main", base: "main", title: "test", body: "", state: "open", merged: false, sha: head }] });
  writePr(p.store, p.root, { number: 1, url: "https://github.com/o/r/pull/1", branch: "main", base: head, rounds: 0, reruns: {} });
  const env = { PATH: `${dirname(fake.bin)}:${p.ctx().env.PATH}` };
  const dry = await maestro(p, ["pr", "merge", "--dry-run"], { env });
  assert.equal(dry.code, 0, dry.stderr);
  const lines = dry.stdout.trimEnd().split("\n");
  assert.equal(lines.at(-1), "not merged");
  assert.deepEqual(lines.slice(0, -1).map(line => line.match(/^(ok|FAIL) ([\w-]+): (.+)$/)?.[2]),
    ["pr-open", "mergeable", "checks", "review-threads", "blocking-issues", "docs-approved", "qa", "reviewer", "auto_merge"]);
  assert.match(lines.find(line => line.includes(" reviewer:"))!, /^FAIL reviewer:/);

  p.store.insertRun({ id: "review", role: "reviewer", requested_tier: "x", label: "", tags: {}, brief_path: "", checkout: p.root, cwd: p.root, timeout_s: 1, deadline_at: 1, created_at: 1, status: "done", concluded_at: 1, report: { result: "verdict: approve" } });
  p.store.insertAttempt({ run_id: "review", n: 1, tier: "x", runtime: "codex", model: "x", argv: [], env: {}, mux: "none", log_path: "", tree, ended_at: 1 });
  const merged = await maestro(p, ["pr", "merge"], { env });
  assert.equal(merged.code, 0, merged.stderr);
  assert.equal(merged.stdout.trimEnd().split("\n").at(-1), `merged merge-${head}`);
});

test("pr create pushes the branch and opens a PR", async () => {
  const p = makeProject(CONFIG.replace("multiplexer: none\n", "multiplexer: none\nissue_tracker: {kind: github, repo: o/r}\n"));
  const gitRoot = (...args: string[]) => execFileSync("git", ["-C", p.root, ...args], { encoding: "utf8" }).trim();
  writeFileSync(join(p.root, ".gitignore"), "/.maestro/maestro.db*\n/.maestro/runs/\n/bin/\n/ghbin/\n");
  commitInit(p.root);
  gitRoot("branch", "-M", "main");
  const originDir = join(p.root, "..", `origin-${Math.random().toString(36).slice(2)}.git`);
  initRepo(originDir, { bare: true });
  gitRoot("remote", "add", "origin", originDir);
  gitRoot("push", "-q", "origin", "main");
  gitRoot("checkout", "-q", "-b", "feat/x");
  writeFileSync(join(p.root, "feature.txt"), "x");
  commitInit(p.root);
  const gh = fakeGh(join(p.root, "ghbin"), {
    issues: [{ id: 1007, number: 7, title: "t", body: "b", state: "open", labels: [], type: null, html_url: "https://github.com/o/r/issues/7" }],
  });
  p.ctx().store.muxState.set("worktree", p.root, JSON.stringify({ mux: "none", ref: null, links: [], issue: "#7" }));
  const env = { PATH: `${dirname(gh.bin)}:${p.ctx().env.PATH}` };
  const out = await maestro(p, ["pr", "create", "--title", "t", "--body-text", "b"], { env });
  assert.equal(out.code, 2, out.stderr);
  const created = await maestro(p, ["pr", "create", "--title", "t", "--body", "b", "--no-closes"], { env });
  assert.equal(created.code, 0, created.stderr);
  assert.equal(created.json.created, true);
  const ls = execFileSync("git", ["ls-remote", "origin", "feat/x"], { cwd: p.root, encoding: "utf8" });
  assert.ok(ls.includes(created.json.head));
  const pull = () => gh.state().pulls!.find((x) => x.number === created.json.number)!;
  assert.equal(pull().body, "b", "--no-closes suppresses Closes #7");
  const kept = await maestro(p, ["pr", "create", "--title", "t2", "--body", "b2"], { env });
  assert.equal(kept.code, 0, kept.stderr);
  assert.deepEqual([pull().title, pull().body], ["t", "b"], "reuse keeps the PR's title and body");
  const replaced = await maestro(p, ["pr", "create", "--title", "t2", "--body", "b2", "--replace"], { env });
  assert.equal(replaced.code, 0, replaced.stderr);
  assert.deepEqual([pull().title, pull().body], ["t2", "b2"], "--replace overwrites title and body; reuse adds no Closes");
});

function maestro(p: Project, args: string[], o: { stdin?: string; cwd?: string; env?: Record<string, string> } = {}): Promise<Out> {
  if (args[0] === "start") {
    let stdout = "", stderr = "";
    const stream = (write: (value: string) => void) => new Writable({ write(chunk, _encoding, done) { write(String(chunk)); done(); } });
    return main(args, {
      cwd: o.cwd ?? p.root, env: { ...p.ctx().env, ...o.env }, ports: freePorts, serveHost: p.serveHost,
      stdin: Readable.from([o.stdin ?? ""]), stdout: stream((value) => { stdout += value; }),
      stderr: stream((value) => { stderr += value; }),
    }).then((code) => {
      let json: any;
      try { json = JSON.parse(stdout); } catch { json = undefined; }
      return { code, stdout, stderr, json };
    });
  }
  return new Promise((resolve, reject) => {
    let base = envs.get(p);
    if (!base) envs.set(p, (base = p.ctx().env));
    const env = { ...base, ...o.env };
    const c = spawn(process.execPath, [MAIN, ...args], { cwd: o.cwd ?? p.root, env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    c.stdout.on("data", (d) => (stdout += d));
    c.stderr.on("data", (d) => (stderr += d));
    c.on("error", reject);
    c.on("close", (code) => {
      let json: any;
      try {
        json = JSON.parse(stdout);
      } catch {
        json = undefined;
      }
      resolve({ code, stdout, stderr, json });
    });
    c.stdin.end(o.stdin ?? "");
  });
}

test("bug-report CLI parses input JSON and dry-runs without GitHub", async () => {
  const p = makeProject();
  const input = { title: "Crash", summary: "summary", happened: "command failed", repro: "step", expected: "works", actual: "fails", severity: 2, severity_reason: "limited" };
  const out = await maestro(p, ["bug-report", "file", "--input", "-", "--dry-run"], { stdin: JSON.stringify(input) });
  assert.equal(out.code, 0, out.stderr);
  assert.equal(out.json.repo, "elsif-dev/maestro");
  assert.match(out.json.digest, /^[0-9a-f]{64}$/);
  assert.match(out.json.body, /command failed/);
  const bad = await maestro(p, ["bug-report", "file", "--input", "-", "--title", "other", "--dry-run"], { stdin: JSON.stringify(input) });
  assert.equal(bad.code, 2);
});

test("bug-report CLI requires the current preview digest and works without config", async () => {
  const p = makeProject();
  const env = p.ctx().env;
  envs.set(p, env);
  rmSync(join(p.root, ".maestro", "config.yml"));
  const gh = fakeGh(join(p.root, "ghbin"), { labels: [{ name: "bug", color: "123456", description: "" }, { name: "severity:2", color: "123456", description: "" }] });
  const o = { env: { PATH: `${dirname(gh.bin)}:${env.PATH}` } };
  const fields = ["file", "--title", "Crash", "--summary", "summary", "--happened", "failed", "--repro", "step", "--expected", "works", "--actual", "fails", "--severity", "2", "--severity-reason", "limited"];
  const context = await maestro(p, ["bug-report", "context"], o);
  assert.equal(context.code, 0, context.stderr);
  assert.equal(context.json.multiplexer, "unknown");
  const preview = await maestro(p, ["bug-report", ...fields, "--dry-run"], o);
  assert.equal(preview.code, 0, preview.stderr);
  const missing = await maestro(p, ["bug-report", ...fields], o);
  assert.equal(missing.json.previewChanged, true);
  assert.equal(gh.calls().length, 0);
  const filed = await maestro(p, ["bug-report", ...fields, "--confirm-digest", preview.json.digest], o);
  assert.equal(filed.code, 0, filed.stderr);
  assert.match(filed.json.filed, /elsif-dev\/maestro\/issues\/\d+/);
  const jsonInput = { title: "Crash", summary: "summary", happened: "failed", repro: "step", expected: "works", actual: "fails", severity: 2, severity_reason: "limited", confirm_digest: preview.json.digest };
  const fromInput = await maestro(p, ["bug-report", "file", "--input", "-"], { ...o, stdin: JSON.stringify(jsonInput) });
  assert.equal(fromInput.code, 0, fromInput.stderr);
  assert.match(fromInput.json.filed, /elsif-dev\/maestro\/issues\/\d+/);
});

test("bug-report CLI context and search work with issue tracking off", async () => {
  const p = makeProject();
  appendFileSync(join(p.root, ".maestro", "config.yml"), "issue_tracker: {kind: none}\n");
  const gh = fakeGh(join(p.root, "ghbin"), { labels: [{ name: "bug", color: "123456", description: "" }] });
  const env = { PATH: `${dirname(gh.bin)}:${p.ctx().env.PATH}` };
  const context = await maestro(p, ["bug-report", "context", "--run", "missing"], { env });
  assert.equal(context.code, 0, context.stderr);
  assert.equal(context.json.runLogs[0].tail, "(no log found)");
  const search = await maestro(p, ["bug-report", "search", "Crash"], { env });
  assert.equal(search.code, 0, search.stderr);
  assert.match(gh.state().lastSearch ?? "", /repo:elsif-dev\/maestro/);
});

test("dispatch prints the report and exits 0", async () => {
  const p = makeProject();
  const r = await maestro(p, ["dispatch", "ts-writer", "--brief-text", "do it"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.status, "done");
  assert.equal(r.json.role, "ts-writer");
  assert.equal(r.json.tier, "sonnet");
  assert.equal(p.calls("claude").length, 1);
});

test("dispatch --test persists the trusted test tag", async () => {
  const p = makeProject();
  const out = await maestro(p, ["dispatch", "ts-writer", "--brief-text", "check", "--detach", "--test", "--tag", "test=false"]);
  assert.equal(out.code, 0, out.stderr);
  assert.equal(p.store.getRun(out.json.run_id)?.tags.test, "true");
});

test("detached dispatch queued for a host prefix exits successfully", async () => {
  const p = makeProject(`${CONFIG}\nworkflow:\n  test_command: "true"\n`);
  seedFullCohort(p, "test", "true");
  const env = p.ctx().env;
  const currentBoot = bootId();
  const currentStart = procStart(process.pid);
  assert.ok(currentBoot);
  assert.ok(currentStart);
  const deps: LeaseDeps = {
    env,
    homedir: () => env.HOME!,
    now: Date.now,
    procStart,
    bootId: () => currentBoot,
    readMounts: () => "rootfs / ext4 rw 0 0\n/dev/sda1 /tmp ext4 rw 0 0\n",
    hostProbe: { load1: () => 0, freeMemBytes: () => 8 * 1024 ** 3, cores: () => 24 },
  };
  const dbPath = leaseDbPath(env, () => env.HOME!);
  openLease(dbPath, deps);
  const holder = admit(dbPath, deps, {
    runId: "cli-test-holder", attemptN: 1, checkout: p.root,
    commands: [{ kind: "test", command: "true" }], width: 1, rssBytes: 0, priority: 0,
    holder: { pid: process.pid, start: currentStart, bootId: currentBoot }, proof: "cli-test-holder-proof", waitUntil: null,
  }, 1);
  assert.equal(holder.ok, "granted");

  const out = await maestro(p, ["dispatch", "ts-writer", "--brief-text", "check", "--detach", "--test"], {
    env: { MAESTRO_LEASE_CAPACITY: "1" },
  });
  try {
    assert.equal(out.code, 0, out.stderr);
    assert.equal(out.json.status, "waiting_lease");
    assert.equal(out.json.lease_position, 1);
  } finally {
    if (typeof out.json?.run_id === "string") await maestro(p, ["stop", out.json.run_id]);
  }
});

test("F6 S8 CLI status exposes the machine envelope and filtered arrays", async () => {
  const p = makeProject();
  const home = join(p.root, "f6-machine-home");
  const unfiltered = await maestro(p, ["status"], { env: { MAESTRO_HOME: home } });
  assert.equal(unfiltered.code, 0, unfiltered.stderr);
  assert.deepEqual(Object.keys(unfiltered.json).sort(), ["machine", "runs", "throughput"]);
  assert.deepEqual(unfiltered.json.runs, []);
  assert.deepEqual(unfiltered.json.machine.holders, []);
  assert.deepEqual(unfiltered.json.machine.queue, []);
  const filtered = await maestro(p, ["status", "--active"], { env: { MAESTRO_HOME: home } });
  assert.equal(filtered.code, 0, filtered.stderr);
  assert.ok(Array.isArray(filtered.json));
});

test("F7 S12 CLI status projects a live explicit wait from a subprocess", async () => {
  const p = makeProject();
  const home = join(p.root, "f7-cli-home");
  const env = { ...p.ctx().env, MAESTRO_HOME: home, MAESTRO_LEASE_CAPACITY: "1" };
  const runId = "f7-s12-cli";
  const brief_path = join(p.runsDir, `${runId}.brief.md`);
  writeFileSync(brief_path, "brief");
  const enqueuedAt = Date.now();
  p.store.insertRun({ id: runId, role: "explorer", requested_tier: "free-cloud", label: "", tags: {}, brief_path,
    checkout: p.root, cwd: p.root, timeout_s: 60, deadline_at: enqueuedAt + 60_000, created_at: enqueuedAt, status: "running" });
  p.store.insertAttempt({ run_id: runId, n: 1, tier: "free-cloud", runtime: "opencode", model: "m", argv: [], env: {},
    mux: "none", launched_at: enqueuedAt - 1_000, pid: 101, log_path: join(p.runsDir, `${runId}.1.jsonl`) } as never);
  const currentBoot = bootId();
  assert.ok(currentBoot);
  const deps: LeaseDeps = {
    env, homedir: () => env.HOME!, now: Date.now, procStart, bootId: () => currentBoot,
    readMounts: () => "rootfs / ext4 rw 0 0\n/dev/sda1 /tmp ext4 rw 0 0\n",
    hostProbe: { load1: () => 0, freeMemBytes: () => 8 * 1024 ** 3, cores: () => 24 },
  };
  const dbPath = leaseDbPath(env, () => env.HOME!);
  openLease(dbPath, deps);
  const blocker = admit(dbPath, deps, {
    runId: "f7-cli-blocker", attemptN: 1, checkout: p.root, commands: [{ kind: "setup", command: "sleep 20" }],
    width: 1, rssBytes: 0, priority: 0,
    holder: { pid: process.pid, start: procStart(process.pid)!, bootId: currentBoot }, proof: "f7-cli-blocker-proof", waitUntil: null,
  }, 1);
  assert.equal(blocker.ok, "granted");
  const { admitExplicit } = await import("../../src/lease/db.ts");
  const holder = spawn("sleep", ["20"]);
  try {
    await new Promise<void>((resolve) => holder.once("spawn", resolve));
    const start = procStart(holder.pid!);
    assert.ok(start);
    const queued = admitExplicit(dbPath, deps, {
      ownerKey: "f7-cli-owner", checkout: p.root, command: "heavy", commands: [{ kind: "explicit", command: "heavy" }],
      width: 1, rssBytes: 0, priority: 0, runId, attemptN: 1,
      holder: { pid: holder.pid!, start, bootId: currentBoot }, proof: "f7-cli-proof", waitUntil: null,
    }, 1);
    assert.equal(queued.ok, "queued");

    const filtered = await maestro(p, ["status", runId], { env });
    assert.equal(filtered.code, 0, filtered.stderr);
    assert.ok(Array.isArray(filtered.json));
    const row = filtered.json[0];
    assert.equal(row.status, "waiting_lease");
    assert.equal(row.lease_waiter, "live");
    assert.equal(typeof row.lease_position, "number");
    assert.equal(typeof row.lease_wait_s, "number");
    assert.ok(row.lease_wait_s >= 0 && row.lease_wait_s < 5, "elapsed wait is bounded by subprocess wall time");
    const active = await maestro(p, ["status", "--active"], { env });
    assert.equal(active.code, 0, active.stderr);
    assert.ok(Array.isArray(active.json));
    const unfiltered = await maestro(p, ["status"], { env });
    assert.equal(unfiltered.code, 0, unfiltered.stderr);
    assert.deepEqual(Object.keys(unfiltered.json).sort(), ["machine", "runs", "throughput"]);
    assert.ok(unfiltered.json.machine.queue.length >= 1);
  } finally {
    holder.kill("SIGKILL");
    p.store.close();
  }
});

test("non-detached dispatch prints its question and exits with QUESTIONS", async () => {
  const p = makeProject();
  fakeMcpWorker(p.binDir, "claude");
  const out = await maestro(p, ["dispatch", "ts-writer", "--brief-text", "pick a database"]);
  assert.equal(out.code, 4, out.stderr);
  assert.equal(typeof out.json?.run_id, "string");
  assert.deepEqual(out.json.pending, [out.json.run_id]);
  assert.equal(out.json.questions.length, 1);
  assert.equal(out.json.questions[0].run_id, out.json.run_id);
  assert.doesNotMatch(out.stdout, /undefined/);
  assert.doesNotMatch(out.stderr, /TypeError/);
  const answered = await maestro(p, ["answer", out.json.questions[0].id, "--text", "sqlite"]);
  assert.equal(answered.code, 0, answered.stderr);
  const finished = await maestro(p, ["wait", out.json.run_id]);
  assert.equal(finished.code, 0, finished.stderr);
  assert.equal(finished.json.reports[0].status, "done");
});

test("dispatch worktree flags override the role and conflict is a usage error", async () => {
  const p = makeProject();
  commitInit(p.root);
  const yes = await maestro(p, ["dispatch", "ts-writer", "--brief-text", "x", "--worktree"]);
  assert.equal(yes.code, 0, yes.stderr);
  assert.equal(p.store.getRun(yes.json.run_id)?.worktree?.path, join(p.root, ".maestro", "worktrees", yes.json.run_id));
  const no = await maestro(p, ["dispatch", "ts-writer", "--brief-text", "x", "--no-worktree"]);
  assert.equal(no.code, 0, no.stderr);
  assert.equal(p.store.getRun(no.json.run_id)?.worktree, undefined);
  const both = await maestro(p, ["dispatch", "ts-writer", "--brief-text", "x", "--worktree", "--no-worktree"]);
  assert.equal(both.code, 2);
  assert.match(both.stderr, /use --worktree or --no-worktree, not both/);
});

test("dirty dispatcher checkout warns and still dispatches a worktree", async () => {
  const p = makeProject();
  commitInit(p.root);
  writeFileSync(join(p.root, "dirty.txt"), "not committed");
  const out = await maestro(p, ["dispatch", "ts-writer", "--brief-text", "x", "--worktree"]);
  assert.equal(out.code, 0, out.stderr);
  assert.match(out.stderr, new RegExp(`maestro: uncommitted changes in ${p.root} are not in the worktree`));
  assert.equal(existsSync(join(p.store.getRun(out.json.run_id)!.checkout, "dirty.txt")), false);
});

test("the CLI git checkout probe declares all three stdio streams", () => {
  const source = readFileSync(MAIN, "utf8");
  assert.ok(/execFileSync\("git", \["-C", cwd, "rev-parse", "--show-toplevel"\], \{ env: io\.env, encoding: "utf8", stdio: \["ignore", "pipe", "pipe"\] \}\)/.test(source),
    "the checkout probe must declare ignored stdin and piped stdout/stderr");
});

test("dispatch --detach prints run_id; wait, status, costs, stop work on it", async () => {
  const p = makeProject();
  const d = await maestro(p, ["dispatch", "explorer", "--brief-text", "look", "--detach", "--tag", "a=1", "--tag", "b=2", "--label", "L"]);
  assert.equal(d.code, 0, d.stderr);
  const id = d.json.run_id as string;
  assert.match(id, /^\d{8}T\d{6}-explorer-[0-9a-f]{6}$/);

  const w = await maestro(p, ["wait", id, "nope", "--for", "30"]);
  assert.equal(w.code, 1, "an unknown run is an error report");
  assert.deepEqual(w.json.pending, []);
  assert.equal(w.json.reports[0].run_id, id);
  assert.equal(w.json.reports[0].status, "done");
  assert.deepEqual(w.json.reports[1], { run_id: "nope", status: "error", result: "unknown run" });

  const run = p.store.getRun(id)!;
  assert.deepEqual(run.tags, { a: "1", b: "2" });
  assert.equal(run.label, "L");

  const s = await maestro(p, ["status", id]);
  assert.equal(s.code, 0, s.stderr);
  assert.equal(s.json[0].run_id, id);
  assert.equal("result" in s.json[0], false);
  const all = await maestro(p, ["status"]);
  assert.equal(all.json.runs.length, 1);
  const active = await maestro(p, ["status", "--active"]);
  assert.deepEqual(active.json, []);

  const st = await maestro(p, ["stop", id, "ghost", "--reason", "x"]);
  assert.equal(st.code, 0, st.stderr);
  assert.deepEqual(st.json, { stopped: [], unknown: ["ghost"], already_ended: [id] });
});

test("costs prints a table, --json gives rows, --tag filters", async () => {
  const p = makeProject();
  await maestro(p, ["dispatch", "explorer", "--brief-text", "x", "--tag", "k=v"]);
  const t = await maestro(p, ["costs"]);
  assert.equal(t.code, 0, t.stderr);
  assert.equal(t.json, undefined);
  assert.match(t.stdout, /group/);
  assert.match(t.stdout, /free-cloud/);
  const j = await maestro(p, ["costs", "--json", "--by", "tag:k"]);
  assert.equal(j.json[0].group, "v");
  const none = await maestro(p, ["costs", "--json", "--tag", "k=other"]);
  assert.deepEqual(none.json, []);
  const bad = await maestro(p, ["costs", "--since", "garbage"]);
  assert.equal(bad.code, 2);
});

test("--brief - reads stdin, --brief FILE reads a file", async () => {
  const p = makeProject();
  const r = await maestro(p, ["dispatch", "ts-writer", "--brief", "-"], { stdin: "from stdin BRIEFMARK" });
  assert.equal(r.code, 0, r.stderr);
  assert.match(JSON.stringify(p.calls("claude")), /BRIEFMARK/);
  const { writeFileSync } = await import("node:fs");
  writeFileSync(join(p.root, "b.md"), "from file FILEMARK");
  const f = await maestro(p, ["dispatch", "ts-writer", "--brief", "b.md"]);
  assert.equal(f.code, 0, f.stderr);
  assert.match(JSON.stringify(p.calls("claude")), /FILEMARK/);
});

test("start accepts exactly one prompt source and one branch", async () => {
  const p = makeProject();
  const { commitInit } = await import("../helpers/project.ts");
  commitInit(p.root);
  const { writeFileSync } = await import("node:fs");
  writeFileSync(join(p.root, "start-prompt.md"), "file prompt");
  for (const [branch, args, expected, stdin] of [
    ["feat/text", ["--prompt", "text prompt"], "text prompt", ""],
    ["feat/file", ["--prompt-file", "start-prompt.md"], "file prompt", ""],
    ["feat/stdin", ["--prompt", "-"], "stdin prompt", "stdin prompt"],
  ] as const) {
    const out = await maestro(p, ["start", branch, ...args, "--mux", "none"], { stdin });
    assert.equal(out.code, 0, out.stderr);
    assert.equal(out.json.branch, branch);
    assert.equal(readFileSync(join(p.runsDir, `start-${branch.replaceAll("/", "-")}.prompt.md`), "utf8"), withCoordination(expected));
  }
  for (const args of [
    ["start", "feat/both", "--prompt", "x", "--prompt-file", "start-prompt.md"],
    ["start", "feat/none"],
    ["start", "--prompt", "x"],
    ["start", "feat/a", "feat/b", "--prompt", "x"],
  ]) assert.equal((await maestro(p, args)).code, 2);
});

test("start passes --report-to into the controller prompt", async () => {
  const p = makeProject();
  commitInit(p.root);
  const out = await maestro(p, ["start", "feat/report-to", "--prompt", "Task", "--report-to", "main-session", "--mux", "none"]);
  assert.equal(out.code, 0, out.stderr);
  assert.equal(readFileSync(join(p.runsDir, "start-feat-report-to.prompt.md"), "utf8"), withCoordination("Task", { reportTo: "main-session" }));
  assert.match(USAGE, /start .*\[--report-to NAME\]/);
});

test("resume continues a run's session", async () => {
  const p = makeProject();
  const d = await maestro(p, ["dispatch", "ts-writer", "--brief-text", "one"]);
  const r = await maestro(p, ["resume", d.json.run_id, "--brief-text", "two"]);
  assert.equal(r.code, 0, r.stderr);
  assert.notEqual(r.json.run_id, d.json.run_id);
  assert.equal(p.calls("claude").length, 2);
  assert.ok(p.calls("claude")[1]!.argv.includes("--resume"));
});

test("non-detached resume prints its question and exits with QUESTIONS", async () => {
  const p = makeProject();
  const parent = await maestro(p, ["dispatch", "ts-writer", "--brief-text", "first"]);
  assert.equal(parent.code, 0, parent.stderr);
  fakeMcpWorker(p.binDir, "claude");

  const out = await maestro(p, ["resume", parent.json.run_id, "--brief-text", "pick a database"]);
  assert.equal(out.code, 4, out.stderr);
  assert.equal(typeof out.json?.run_id, "string");
  assert.notEqual(out.json.run_id, parent.json.run_id);
  assert.deepEqual(out.json.pending, [out.json.run_id]);
  assert.equal(out.json.questions.length, 1);
  assert.equal(out.json.questions[0].run_id, out.json.run_id);
  assert.doesNotMatch(out.stdout, /undefined/);
  assert.doesNotMatch(out.stderr, /TypeError/);

  const answered = await maestro(p, ["answer", out.json.questions[0].id, "--text", "sqlite"]);
  assert.equal(answered.code, 0, answered.stderr);
  const finished = await maestro(p, ["wait", out.json.run_id]);
  assert.equal(finished.code, 0, finished.stderr);
  assert.equal(finished.json.reports[0].status, "done");
});

test("exit 1: a run that ended in error", async () => {
  const p = makeProject();
  p.bin("claude", { stdout: "", stderr: "boom", status: 1 });
  const r = await maestro(p, ["dispatch", "ts-writer", "--brief-text", "x"]);
  assert.equal(r.code, 1, r.stderr);
  assert.equal(r.json.status, "error");
});

test("exit 3: wait --for elapses with a run pending", async () => {
  const p = makeProject();
  p.bin("claude", { stdout: fixture("claude", "working"), sleep: "forever" });
  const d = await maestro(p, ["dispatch", "ts-writer", "--brief-text", "x", "--detach"]);
  const id = d.json.run_id as string;
  await until(() => p.store.getAttempt(id, 1)?.pid);
  const w = await maestro(p, ["wait", id, "--for", "1"]);
  assert.equal(w.code, 3, w.stderr);
  assert.deepEqual(w.json, { reports: [], pending: [id], questions: [], tasks: [] });
  const st = await maestro(p, ["stop", id]);
  assert.deepEqual(st.json, { stopped: [id], unknown: [], already_ended: [] });
  const w2 = await maestro(p, ["wait", id, "--for", "30"]);
  assert.equal(w2.json.reports[0].status, "stopped");
});

test("exit 2: usage, unknown command, bad flag, routing, config, cmux", async () => {
  const p = makeProject();
  const bad = await maestro(p, ["dispatch", "ts-writer", "--brief-text", "x", "--bogus"]);
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /usage: maestro/);
  assert.equal(bad.stdout, "");
  assert.equal((await maestro(p, [])).code, 2);
  assert.equal((await maestro(p, ["frobnicate"])).code, 2);
  
  assert.equal((await maestro(p, ["dispatch", "ts-writer"])).code, 2, "no brief");
  assert.equal((await maestro(p, ["dispatch", "ts-writer", "--brief-text", "x", "--timeout", "abc"])).code, 2);
  assert.equal((await maestro(p, ["dispatch", "ts-writer", "--brief-text", "x", "--tag", "nokv"])).code, 2);
  assert.equal((await maestro(p, ["wait"])).code, 2);
  const role = await maestro(p, ["dispatch", "nobody", "--brief-text", "x"]);
  assert.equal(role.code, 2);
  assert.match(role.stderr, /unknown role/);
  const cm = await maestro(p, ["dispatch", "ts-writer", "--brief-text", "x", "--mux", "cmux"]);
  assert.equal(cm.code, 2);
  assert.match(cm.stderr, /multiplexer unavailable/);
  assert.equal((await maestro(p, ["dispatch", "ts-writer", "--brief-text", "x", "--mux", "tmux"])).code, 2);
  assert.equal((await maestro(p, ["status", "ghost"])).code, 2);
  assert.equal((await maestro(p, ["config", "nope"])).code, 2);

  const { rmSync } = await import("node:fs");
  rmSync(join(p.root, ".maestro", "config.yml"));
  const c = await maestro(p, ["status"]);
  assert.equal(c.code, 2);
  assert.match(c.stderr, /config\.yml is missing/);
});

/**
 * A PATH holding only git, so no model CLI is reachable. Not /usr/bin:/bin: hosts may
 * install claude, codex or opencode there (#430, #433).
 */
function gitOnlyPath(p: Project): string {
  const dir = join(p.root, "git-only-bin");
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
    symlinkSync(execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim(), join(dir, "git"));
  }
  return dir;
}

test("config check reports reachability and weaker-confinement warnings", async () => {
  const p = makeProject();
  const r = await maestro(p, ["config", "check"]);
  assert.equal(r.code, 0, r.stderr);
  const tiers = Object.fromEntries(r.json.tiers.map((t: any) => [t.name, t]));
  assert.equal(tiers["sonnet"].reachable, true);
  assert.equal(tiers["free-cloud"].reachable, true);
  assert.ok(r.json.warnings.some((w: any) => w.runtime === "opencode"), JSON.stringify(r.json.warnings));
  assert.equal(r.json.multiplexer, "none");
  assert.ok(!r.json.warnings.some((w: any) => w.role), JSON.stringify(r.json.warnings));

  const { appendFileSync } = await import("node:fs");
  appendFileSync(join(p.root, ".maestro", "config.local.yml"),
    "roles:\n  db-writer:\n    description: Runs DB tests.\n    access: write\n    grants: {network: true, host_commands: [mix test *]}\n    prompt: x\n");
  const host = await maestro(p, ["config", "check"]);
  assert.equal(host.code, 0, host.stderr);
  const hw = host.json.warnings.filter((w: any) => w.role === "db-writer");
  assert.ok(hw.length > 0 && hw.every((w: any) => w.runtime === "claude" && /mix test/.test(w.message)), JSON.stringify(host.json.warnings));

  const none = await maestro(p, ["config", "check"], { env: { PATH: gitOnlyPath(p) } });
  assert.equal(none.code, 0, none.stderr);
  assert.equal(none.json.tiers.every((t: any) => t.reachable === false), true);

  const { writeFileSync } = await import("node:fs");
  writeFileSync(join(p.root, ".maestro", "config.yml"), "version: 2\n");
  const bad = await maestro(p, ["config", "check"]);
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /config\.yml/);
});

test("config check probes grok tier and reports docs confinement warnings", async () => {
  const grokConfig = CONFIG.replace("roles:\n", `  - name: grok-test
    runtime: grok
    models: [grok-4.7]
    context: 256000
    price: {input: 3, output: 15, cache_read: 0.75, cache_write: 3}
roles:
  grok-docs:
    description: Writes documentation.
    access: docs
    default_tier: grok-test
    prompt: Write docs.
`);
  const p = makeProject(grokConfig);
  p.bin("grok", { stdout: "grok 1.0.70\n" });
  const reachable = await maestro(p, ["config", "check"]);
  assert.equal(reachable.code, 0, reachable.stderr);
  assert.equal(reachable.json.tiers.find((x: any) => x.name === "grok-test")?.reachable, true);
  assert.ok(reachable.json.warnings.some((w: any) => w.runtime === "grok" && /tool|rule/i.test(w.message)));
  const missing = await maestro(p, ["config", "check"], { env: { PATH: gitOnlyPath(p) } });
  assert.equal(missing.code, 0, missing.stderr);
  assert.equal(missing.json.tiers.find((x: any) => x.name === "grok-test")?.reachable, false);
});

test("multiplexer: cmux in the config exits 2 when the binary is not on PATH", async () => {
  const p = makeProject();
  const { appendFileSync } = await import("node:fs");
  appendFileSync(join(p.root, ".maestro", "config.local.yml"), "multiplexer: cmux\n");
  const r = await maestro(p, ["dispatch", "ts-writer", "--brief-text", "x"]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /multiplexer unavailable/);
});

test("Important 2: a detached dispatch --mux none keeps its rerun on none, even when a separate wait's config default is cmux", async () => {
  const p = makeProject();
  const { appendFileSync } = await import("node:fs");
  appendFileSync(join(p.root, ".maestro", "config.local.yml"), "multiplexer: cmux\n");
  p.bin("opencode", {
    stdout: fixture("opencode", "success"),
    byArgs: { "opencode/big-pickle": { stdout: fixture("opencode", "model_unavailable"), status: 1 } },
  });
  const d = await maestro(p, ["dispatch", "explorer", "--brief-text", "b", "--mux", "none", "--detach"]);
  assert.equal(d.code, 0, d.stderr);
  // A separate `wait` process builds its ctx from the config default (cmux, no real binary on PATH);
  // without the fix, the rerun it hosts would try cmux and fail.
  const r = await maestro(p, ["wait", d.json.run_id]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.reports[0].status, "done");
  assert.equal(r.json.reports[0].attempts.length, 2);
});

test("resume --mux overrides the inherited mux", async () => {
  const p = makeProject();
  const d = await maestro(p, ["dispatch", "explorer", "--brief-text", "one"]);
  assert.equal(d.code, 0, d.stderr);
  const { appendFileSync } = await import("node:fs");
  appendFileSync(join(p.root, ".maestro", "config.local.yml"), "multiplexer: cmux\n");
  const bad = await maestro(p, ["resume", d.json.run_id, "--brief-text", "two", "--mux", "tmux"]);
  assert.equal(bad.code, 2);
  const r = await maestro(p, ["resume", d.json.run_id, "--brief-text", "two", "--mux", "none"]);
  assert.equal(r.code, 0, r.stderr); // the config's cmux (no real binary) would otherwise fail this
});

test("Task 7: inbox, answer, send, wait exit 4, and status shows input_required/open_questions", async () => {
  const p = makeProject();
  p.bin("opencode", { stdout: fixture("opencode", "success"), sleep: "forever" });
  const d = await maestro(p, ["dispatch", "explorer", "--brief-text", "b", "--detach"]);
  const id = d.json.run_id as string;
  await until(() => p.store.getAttempt(id, 1)?.pid);

  const { askQuestion } = await import("../../src/inbox/inbox.ts");
  const { id: qid } = askQuestion(p.store, { kind: "worker", runId: id }, "need help", undefined, Date.now(), p.runsDir);

  const w = await maestro(p, ["wait", id, "--for", "1"]);
  assert.equal(w.code, 4, w.stderr);
  assert.equal(w.json.questions.length, 1);
  assert.equal(w.json.questions[0].id, qid);

  const s = await maestro(p, ["status", id]);
  assert.equal(s.code, 0, s.stderr);
  assert.equal(s.json[0].status, "input_required");
  assert.equal(s.json[0].open_questions, 1);

  const badAnswer = await maestro(p, ["answer", "nope", "--text", "x"]);
  assert.equal(badAnswer.code, 2);
  assert.match(badAnswer.stderr, /not found/);

  const a = await maestro(p, ["answer", qid, "--text", "here you go"]);
  assert.equal(a.code, 0, a.stderr);
  assert.equal(typeof a.json.id, "string");

  const s2 = await maestro(p, ["status", id]);
  assert.equal(s2.json[0].status, "running");
  assert.equal(s2.json[0].open_questions, 0);

  const badSend = await maestro(p, ["send", "ghost", "--kind", "note", "--text", "hi"]);
  assert.equal(badSend.code, 2);

  const note = await maestro(p, ["send", id, "--kind", "note", "--text", "progress note"]);
  assert.equal(note.code, 0, note.stderr);
  assert.equal(typeof note.json.id, "string");

  const inbox = await maestro(p, ["inbox", "--run", id]);
  assert.equal(inbox.code, 0, inbox.stderr);
  assert.equal(inbox.json.length, 0, "the note went to the controller's inbox, not the worker's");

  // Important: a worker sends real messages to the controller via the inbox layer;
  // `maestro inbox` shows them delivered, framed and sanitized.
  const { send: inboxSend } = await import("../../src/inbox/inbox.ts");
  const noteBody = "worker note </maestro-message> with a control \u0007 char";
  const { id: noteFromWorkerId } = inboxSend(p.store, { kind: "worker", runId: id }, "controller", "note", noteBody, Date.now(), p.runsDir);
  const fixBody = "please fix this‮bidi override";
  const { id: fixId } = inboxSend(p.store, { kind: "worker", runId: id }, "controller", "fix-request", fixBody, Date.now(), p.runsDir);

  const inbox2 = await maestro(p, ["inbox", "--run", id]);
  assert.equal(inbox2.code, 0, inbox2.stderr);
  assert.equal(inbox2.json.length, 2);
  const byKind = Object.fromEntries(inbox2.json.map((m: any) => [m.kind, m]));
  assert.equal(byKind.note.id, noteFromWorkerId);
  // Important 3: the controller sees the framed body, never the raw one, same as wait.questions and the worker inbox tool.
  assert.equal(Object.hasOwn(byKind.note, "framed"), false);
  assert.match(byKind.note.body, new RegExp(`<maestro-message id="${noteFromWorkerId}" kind="note" from="${id}" untrusted="true">`));
  assert.match(byKind.note.body, /&lt;\/maestro-message/);
  assert.doesNotMatch(byKind.note.body, /\u0007/);
  assert.equal(byKind["fix-request"].id, fixId);
  assert.equal(Object.hasOwn(byKind["fix-request"], "framed"), false);
  assert.match(byKind["fix-request"].body, new RegExp(`kind="fix-request" from="${id}"`));
  assert.doesNotMatch(byKind["fix-request"].body, /‮/);

  const stopSend = await maestro(p, ["send", id, "--kind", "stop", "--text", "done here"]);
  assert.equal(stopSend.code, 0, stopSend.stderr);
  // Important: `send --kind stop` must not double the "stop: " prefix that stop() itself adds.
  assert.equal(p.store.attempts(id).at(-1)!.stop_reason, "stop: done here");
  const w2 = await maestro(p, ["wait", id, "--for", "30"]);
  assert.equal(w2.json.reports[0].status, "stopped");
});

test("_run runs an attempt through the CLI and exits with its code", async () => {
  const p = makeProject();
  const ctx = p.ctx({ mux: (await import("../helpers/project.ts")).inertMux() });
  const { dispatch } = await import("../../src/dispatch/launch.ts");
  const d = (await dispatch({ ...ctx, self: [process.execPath, MAIN] }, {
    role: "ts-writer", brief: "x", cwd: p.root, detach: true,
  })) as { run_id: string };
  const r = await maestro(p, ["_run", `${d.run_id}/1`], { env: { MAESTRO_VIEW: "1" } });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(p.store.getAttempt(d.run_id, 1)!.exit_code, 0);
  assert.equal((await maestro(p, ["_run", "bad"])).code, 2);
  assert.equal((await maestro(p, ["_run", "ghost/1"])).code, 2);
});

const BALANCE_BILLING = "billing: {claude: {mode: subscription}, codex: {mode: subscription}, opencode: {mode: api}}\n";

function seedBalanceClaude(p: Project): void {
  const log = join(p.runsDir, "balance-claude.jsonl");
  const nowSeconds = Math.floor(Date.now() / 1000);
  const source = readFileSync(new URL("../fixtures/budget/claude.jsonl", import.meta.url), "utf8");
  writeFileSync(log, source.replaceAll("1792632600", String(nowSeconds + 7200)).replaceAll("1792623600", String(nowSeconds + 7 * 86400)));
  p.store.insertRun({ id: "balance-seed", role: "dev", requested_tier: "sonnet", label: "", tags: {}, brief_path: "b", checkout: p.root, cwd: p.root,
    timeout_s: 60, deadline_at: Date.now(), created_at: Date.now() - 1000, status: "done", concluded_at: Date.now() });
  p.store.insertAttempt({ run_id: "balance-seed", n: 1, tier: "sonnet", runtime: "claude", model: "claude-sonnet-5", argv: [], env: {}, mux: "none",
    launched_at: Date.now() - 1000, ended_at: Date.now(), exit_code: 0, log_path: log });
}

test("S7: tune table and JSON show subscription rows, required columns and excluded API runtimes", async () => {
  const p = makeProject(CONFIG + BALANCE_BILLING);
  try {
    const table = await maestroWithPorts(p, ["tune", "--dry-run"]);
    assert.equal(table.code, 0, table.stderr);
    for (const header of ["runtime", "source", "window", "used", "resets", "current", "new"]) assert.match(table.stdout.toLowerCase(), new RegExp(header));
    assert.match(table.stdout, /claude/);
    assert.match(table.stdout, /codex/);
    assert.match(table.stdout, /opencode.*excluded|excluded.*opencode/i);
    const json = await maestroWithPorts(p, ["tune", "--dry-run", "--json"]);
    assert.equal(json.code, 0, json.stderr);
    assert.deepEqual(json.json.runtimes.map((r: any) => r.runtime).sort(), ["claude", "codex"]);
    assert.ok(json.json.excluded.includes("opencode"));
    assert.deepEqual(Object.keys(json.json.runtimes[0]).sort(), ["currentShare", "newShare", "runtime", "source", "weight"]);
    for (const row of json.json.runtimes) {
      assert.equal(row.source, "none");
      assert.equal(row.currentShare, 0.5);
      assert.equal(row.newShare, null);
    }
  } finally { p.store.close(); }
});

test("S7: tune with no subscriptions exits with usage code", async () => {
  const p = makeProject(CONFIG);
  try {
    const result = await maestroWithPorts(p, ["tune", "--json"]);
    assert.equal(result.code, 2);
    assert.match(result.stderr, /no subscription runtimes/i);
  } finally { p.store.close(); }
});

test("S7: tune reads a configured rolling budget and recorded tokens", async () => {
  const p = makeProject(CONFIG + "billing: {opencode: {mode: subscription, budget: {tokens: 1000, window: 7d}}}\n");
  try {
    const now = Date.now();
    p.store.insertRun({ id: "configured-budget", role: "dev", requested_tier: "free-local", label: "", tags: {}, brief_path: "b",
      checkout: p.root, cwd: p.root, timeout_s: 60, deadline_at: now, created_at: now - 1000, status: "done", concluded_at: now });
    p.store.insertAttempt({ run_id: "configured-budget", n: 1, tier: "free-local", runtime: "opencode", model: "local/qwen",
      argv: [], env: {}, mux: "none", launched_at: now - 1000, ended_at: now, exit_code: 0, log_path: "unused",
      tokens: { input: 200, output: 50, cache_read: 0, cache_write: 0 } });
    const json = await maestroWithPorts(p, ["tune", "--dry-run", "--json"]);
    assert.equal(json.code, 0, json.stderr);
    assert.equal(json.json.runtimes.length, 1);
    assert.equal(json.json.runtimes[0].source, "configured");
    assert.equal(json.json.runtimes[0].window, "7d");
    assert.equal(json.json.runtimes[0].resetsAt, null);
    assert.equal(json.json.runtimes[0].usedPct, 0.25);
    const table = await maestroWithPorts(p, ["tune", "--dry-run"]);
    assert.equal(table.code, 0, table.stderr);
    assert.match(table.stdout, /opencode.*configured.*7d.*25\.0%.*rolling/);
  } finally { p.store.close(); }
});

test("S8: dry-run set previews a weight without persisting snapshots or overrides", async () => {
  const p = makeProject(CONFIG + BALANCE_BILLING);
  try {
    seedBalanceClaude(p);
    const result = await maestroWithPorts(p, ["tune", "--dry-run", "--set", "codex=2", "--json"]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.json.runtimes.find((r: any) => r.runtime === "codex")?.weight, 2);
    assert.deepEqual((p.store as any).budget.overrides(), new Map());
    assert.deepEqual((p.store as any).budget.snapshots(), []);
  } finally { p.store.close(); }
});

test("S8: valid set and clear persist only outside dry-run", async () => {
  const p = makeProject(CONFIG + BALANCE_BILLING);
  try {
    seedBalanceClaude(p);
    assert.equal((await maestroWithPorts(p, ["tune", "--set", "codex=2"])).code, 0);
    assert.equal((p.store as any).budget.overrides().get("codex"), 2);
    assert.equal((p.store as any).budget.snapshots().find((s: any) => s.runtime === "claude")?.source, "cli");
    assert.equal((await maestroWithPorts(p, ["tune", "--dry-run", "--clear", "codex"])).code, 0);
    assert.equal((p.store as any).budget.overrides().get("codex"), 2);
    assert.equal((await maestroWithPorts(p, ["tune", "--clear", "codex"])).code, 0);
    assert.equal((p.store as any).budget.overrides().has("codex"), false);
  } finally { p.store.close(); }
});

test("S7: current share uses recent concluded picks; an unmeasured runtime has no proposed share", async () => {
  const p = makeProject(CONFIG + BALANCE_BILLING);
  try {
    seedBalanceClaude(p);
    const result = await maestroWithPorts(p, ["tune", "--dry-run", "--json"]);
    assert.equal(result.code, 0, result.stderr);
    const claude = result.json.runtimes.find((r: any) => r.runtime === "claude");
    const codex = result.json.runtimes.find((r: any) => r.runtime === "codex");
    assert.equal(claude.source, "cli");
    assert.equal(claude.currentShare, 1);
    assert.equal(claude.newShare, 1);
    assert.equal(codex.source, "none");
    assert.equal(codex.currentShare, 0);
    assert.equal(codex.newShare, null);
  } finally { p.store.close(); }
});

test("S8: malformed, non-positive, unknown and API overrides fail before any write", async () => {
  const p = makeProject(CONFIG + BALANCE_BILLING);
  try {
    for (const args of [["--set", "codex"], ["--set", "codex=0"], ["--set", "codex=-1"], ["--set", "codex=oops"],
      ["--set", "unknown=2"], ["--set", "opencode=2"], ["--clear", "unknown"], ["--clear", "opencode"]]) {
      const result = await maestroWithPorts(p, ["tune", ...args]);
      assert.equal(result.code, 2, `${args.join(" ")}: ${result.stderr}`);
      assert.doesNotMatch(result.stderr, /unknown command/);
      assert.deepEqual((p.store as any).budget.overrides(), new Map());
      assert.deepEqual((p.store as any).budget.snapshots(), []);
    }
  } finally { p.store.close(); }
});

test("S1/S11/S12: tune and deprecated CLI alias preserve stdout; tune skips the live Grok probe", async () => {
  const p = makeProject(CONFIG + "billing: {grok: {mode: subscription, budget: {tokens: 1000, window: 7d}}}\n");
  const dir = join(p.root, "fake-grok-bin");
  mkdirSync(dir, { recursive: true });
  const marker = join(p.root, "grok-called.log");
  const fake = join(dir, "grok");
  writeFileSync(fake, `#!/bin/sh\nprintf called > '${marker}'\n`);
  chmodSync(fake, 0o755);
  p.ctx().env.PATH = `${dir}:${p.ctx().env.PATH}`;
  try {
    const tuned = await maestroWithPorts(p, ["tune", "--dry-run", "--json"]);
    const alias = await maestroWithPorts(p, ["balance-agents", "--dry-run", "--json"]);
    assert.equal(tuned.code, 0, tuned.stderr);
    assert.equal(alias.code, tuned.code);
    assert.equal(alias.stdout, tuned.stdout);
    assert.match(alias.stderr, /balance-agents is deprecated; use maestro tune/);
    assert.match(tuned.stderr, /grok: live probe skipped; dispatch and maestro mcp refresh it/);
    assert.doesNotMatch(tuned.stdout, /live probe skipped/);
    assert.equal(existsSync(marker), false, "CLI tune must not start the fake Grok executable");
    assert.equal(tuned.json.runtimes[0].source, "configured");
  } finally { p.store.close(); }
});

test("S6: one-shot dispatch exits with a pending fake Grok probe", async () => {
  const p = makeProject(CONFIG + "billing: {grok: {mode: subscription}}\n");
  const dir = join(p.root, "fake-grok-bin");
  mkdirSync(dir, { recursive: true });
  const log = join(p.root, "grok-invoked.log");
  const binary = join(dir, "grok");
  writeFileSync(binary, `#!/bin/sh\nprintf '%s' "$*" > "$GROK_CALL_LOG"\nexec cat >/dev/null\n`);
  chmodSync(binary, 0o755);
  const env = { ...p.ctx().env, PATH: `${dir}:${p.ctx().env.PATH}`, GROK_CALL_LOG: log };
  try {
    // A leaked (ref'd) probe keeps dispatch alive until GROK_PROBE_TIMEOUT_MS; a released one lets it exit at once.
    // The exit deadline starts when the probe starts, so slow CLI startup under suite load cannot trip it (#126).
    const exitGraceMs = GROK_PROBE_TIMEOUT_MS * 2 / 3;
    const startCeilingMs = 120_000;
    const result = await new Promise<{ code: number | null; killed: "none" | "before-probe" | "after-probe"; started: boolean }>((resolve) => {
      const child = spawn(process.execPath, [MAIN, "dispatch", "explorer", "--brief-text", "pending", "--detach"], {
        cwd: p.root, env, stdio: ["ignore", "ignore", "pipe"],
      });
      let killed: "none" | "before-probe" | "after-probe" = "none";
      let exitDeadline: number | undefined;
      const startDeadline = Date.now() + startCeilingMs;
      const watch = setInterval(() => {
        if (exitDeadline === undefined && existsSync(log)) exitDeadline = Date.now() + exitGraceMs;
        const deadline = exitDeadline ?? startDeadline;
        if (Date.now() < deadline) return;
        killed = exitDeadline === undefined ? "before-probe" : "after-probe";
        child.kill("SIGKILL");
      }, 10);
      child.once("close", (code) => {
        clearInterval(watch);
        // The probe child is spawned before dispatch exits but may write its marker a little later under load.
        const markerDeadline = Date.now() + 10_000;
        const checkMarker = (): void => {
          const started = existsSync(log);
          if (started || Date.now() >= markerDeadline) resolve({ code, killed, started });
          else setTimeout(checkMarker, 10);
        };
        checkMarker();
      });
    });
    assert.notEqual(result.killed, "before-probe", `dispatch neither started the probe nor exited within ${startCeilingMs}ms`);
    assert.notEqual(result.killed, "after-probe", `pending probe kept one-shot dispatch alive ${exitGraceMs}ms after it started`);
    assert.equal(result.started, true, "dispatch did not start the fake subscription probe");
    assert.equal(result.code, 0);
    assert.equal(readFileSync(log, "utf8"), "agent --no-leader stdio");
  } finally { p.store.close(); }
});

const F9_ASOF = 1_794_443_400_000; // 2026-11-12T00:30:00.000Z
const F9_WINDOW = 14 * 24 * 60 * 60 * 1000;
const F9_UNIT = "heavy commands completed per hour";
const F9_THROUGHPUT_KEYS = ["aggregate", "asOf", "coverage", "hourAlignment", "identities", "minSamples", "omitted", "session", "unit", "windowMs", "windowStart"];

function seedF9Run(p: Project, id: string): void {
  const brief = join(p.runsDir, `${id}.brief.md`);
  writeFileSync(brief, "brief");
  p.store.insertRun({
    id, role: "explorer", requested_tier: "free-cloud", label: "", tags: {}, brief_path: brief,
    checkout: p.root, cwd: p.root, timeout_s: 60, deadline_at: F9_ASOF + 60_000,
    created_at: F9_ASOF - 60_000, status: "running",
  } as any);
  p.store.insertAttempt({
    run_id: id, n: 1, tier: "free-cloud", runtime: "opencode", model: "m", argv: [], env: {},
    mux: "none", launched_at: F9_ASOF - 60_000, pid: 101,
    log_path: join(p.runsDir, `${id}.1.jsonl`),
  } as any);
}

test("F9 S12 CLI status keeps runs and machine when the throughput load throws", async () => {
  const p = makeProject();
  const home = join(p.root, "f9-cli-error-home");
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(join(p.root, ".maestro", "maestro.db"));
    db.exec("DROP TABLE command_samples");
    db.close();

    const out = await maestro(p, ["status"], { env: { MAESTRO_HOME: home } });
    assert.equal(out.code, 0, out.stderr);
    assert.ok(Array.isArray(out.json.runs));
    assert.ok(out.json.machine);
    assert.deepEqual(Object.keys(out.json.throughput).sort(), ["error", "unit"]);
    assert.equal(out.json.throughput.unit, F9_UNIT);
    assert.equal(typeof out.json.throughput.error, "string");
    assert.ok(out.json.throughput.error.length > 0);
  } finally {
    p.store.close();
  }
});

test("F9 S13 CLI unfiltered status carries throughput and filtered status stays arrays", async () => {
  const p = makeProject();
  p.ctx().env.MAESTRO_HOME = join(p.root, "f9-cli-home");
  seedF9Run(p, "f9-cli-run");
  try {
    const realNow = Date.now;
    let unfiltered: Out;
    try {
      Date.now = () => F9_ASOF;
      unfiltered = await maestroWithPorts(p, ["status"]);
    } finally {
      Date.now = realNow;
    }
    assert.equal(unfiltered.code, 0, unfiltered.stderr);
    assert.deepEqual(Object.keys(unfiltered.json).sort(), ["machine", "runs", "throughput"]);

    const throughput = unfiltered.json.throughput;
    assert.deepEqual(Object.keys(throughput).sort(), F9_THROUGHPUT_KEYS);
    assert.equal("error" in throughput, false);
    assert.equal(throughput.unit, F9_UNIT);
    assert.equal(throughput.hourAlignment, "utc");
    assert.equal(throughput.asOf, F9_ASOF);
    assert.equal(throughput.windowStart, F9_ASOF - F9_WINDOW);
    assert.equal(throughput.windowMs, F9_WINDOW);
    assert.equal(throughput.minSamples, 5);
    assert.deepEqual(throughput.aggregate, { baseline: null, brokered: null, comparison: "unknown" });
    assert.deepEqual(throughput.identities, []);
    assert.deepEqual(throughput.omitted, []);
    assert.equal(throughput.session, null);
    assert.deepEqual(throughput.coverage, [
      { runtime: "claude", coverage: "observed", counts: null },
      { runtime: "codex", coverage: "unobserved", counts: null },
      { runtime: "opencode", coverage: "unobserved", counts: null },
      { runtime: "grok", coverage: "unobserved", counts: null },
    ]);

    const { status: directStatus } = await import("../../src/dispatch/status.ts");
    const direct = await directStatus(p.ctx({ now: () => F9_ASOF }), {}) as any;
    assert.deepEqual(throughput, direct.throughput, "the CLI prints the same throughput object status returns");

    const active = await maestroWithPorts(p, ["status", "--active"]);
    assert.equal(active.code, 0, active.stderr);
    assert.ok(Array.isArray(active.json));
    assert.ok(active.json.every((row: any) => !("throughput" in row)), "filtered status rows have no throughput key");

    const byId = await maestroWithPorts(p, ["status", "f9-cli-run"]);
    assert.equal(byId.code, 0, byId.stderr);
    assert.ok(Array.isArray(byId.json));
    assert.equal(byId.json[0]?.run_id, "f9-cli-run");
    assert.ok(byId.json.every((row: any) => !("throughput" in row)), "status <id> stays a StatusRow array");
  } finally {
    p.store.close();
  }
});

type CliAuditBody = {
  runs?: { run_id?: string; cwd?: unknown }[];
  machine?: unknown;
  throughput?: unknown;
  audits?: FeatureAudit[];
};

test("F6 audit S4 S8 CLI status awaits unfiltered audits in first-seen order and still rejects an unknown run", async () => {
  const world = auditWorld();
  try {
    seedComplete(world.store, world.alpha);
    seedBeta(world.store, world.beta);
    seedRuns(world);
    const out = await runMaestro(world, ["status"]);
    assert.equal(out.code, 0, out.stderr);
    const body = out.json as CliAuditBody;
    assert.ok(body && typeof body === "object" && !Array.isArray(body), "unfiltered CLI status must stay an object");
    assert.deepEqual(Object.keys(body).filter((key) => key !== "audits").sort(), ["machine", "runs", "throughput"]);
    assert.deepEqual(body.runs?.map((row) => row.run_id), [...RUN_ORDER]);
    assert.equal(body.runs?.every((row) => !Object.hasOwn(row, "audit") && !Object.hasOwn(row, "cwd")), true);
    assert.ok(body.machine);
    assert.ok(body.throughput);
    assert.equal(Object.keys(body).at(-1), "audits", "unfiltered CLI status must append audits last");
    assert.deepEqual(body.audits, [expectedComplete(world.alpha), expectedBeta(world.beta)]);
    const missing = await runMaestro(world, ["status", "missing-audit-run"]);
    assert.equal(missing.code, 2, missing.stderr);
    assert.match(missing.stderr, /unknown run missing-audit-run/);
  } finally { world.close(); }
});

test("F6 audit S5 S8 CLI status ids keep an array and attach audit only to the first returned row", async () => {
  const world = auditWorld();
  try {
    seedComplete(world.store, world.alpha);
    seedBeta(world.store, world.beta);
    seedRuns(world);
    const ids = [RUNS.alpha2, RUNS.plain, RUNS.beta1, RUNS.alpha1, RUNS.numbered];
    const out = await runMaestro(world, ["status", ...ids]);
    assert.equal(out.code, 0, out.stderr);
    assert.ok(Array.isArray(out.json), "filtered CLI status must stay an array");
    const rows = out.json as { run_id?: string; audit?: FeatureAudit; cwd?: unknown; throughput?: unknown }[];
    assert.deepEqual(rows.map((row) => row.run_id), ids);
    assert.deepEqual(rows[0]?.audit, expectedComplete(world.alpha));
    assert.equal(Object.hasOwn(rows[1] ?? {}, "audit"), false);
    assert.deepEqual(rows[2]?.audit, expectedBeta(world.beta));
    assert.equal(Object.hasOwn(rows[3] ?? {}, "audit"), false);
    assert.equal(Object.hasOwn(rows[4] ?? {}, "audit"), false);
    assert.equal(rows.every((row) => !Object.hasOwn(row, "cwd") && !Object.hasOwn(row, "throughput")), true);
  } finally { world.close(); }
});

test("F6 audit S5 S8 CLI status --active keeps an array and attaches audit only to the first row of each feature", async () => {
  const world = auditWorld();
  try {
    seedComplete(world.store, world.alpha);
    seedBeta(world.store, world.beta);
    seedRuns(world);
    const out = await runMaestro(world, ["status", "--active"]);
    assert.equal(out.code, 0, out.stderr);
    assert.ok(Array.isArray(out.json), "active CLI status must stay an array");
    const rows = out.json as { run_id?: string; audit?: FeatureAudit }[];
    assert.deepEqual(rows.map((row) => row.run_id), [...RUN_ORDER]);
    assert.deepEqual(rows[0]?.audit, expectedComplete(world.alpha));
    assert.deepEqual(rows[1]?.audit, expectedBeta(world.beta));
    assert.equal(Object.hasOwn(rows[2] ?? {}, "audit"), false);
    assert.equal(Object.hasOwn(rows[3] ?? {}, "audit"), false);
    assert.equal(Object.hasOwn(rows[4] ?? {}, "audit"), false);
  } finally { world.close(); }
});

test("F6 audit S6 CLI no-record status keeps runs, machine, and throughput with no audit keys", async () => {
  const world = auditWorld();
  try {
    seedRuns(world);
    const out = await runMaestro(world, ["status"]);
    assert.equal(out.code, 0, out.stderr);
    const body = out.json as CliAuditBody;
    assert.deepEqual(Object.keys(body).sort(), ["machine", "runs", "throughput"]);
    assert.deepEqual(body.runs?.map((row) => row.run_id), [...RUN_ORDER]);
    assert.equal(JSON.stringify(body).includes('"audit"'), false);
    assert.ok(body.machine);
    assert.ok(body.throughput);
    const active = await runMaestro(world, ["status", "--active"]);
    assert.equal(active.code, 0, active.stderr);
    assert.ok(Array.isArray(active.json));
    assert.equal(JSON.stringify(active.json).includes('"audit"'), false);
    assert.deepEqual((active.json as { run_id?: string }[]).map((row) => row.run_id), [...RUN_ORDER]);
  } finally { world.close(); }
});

test("#309: issue relink repoints the worktree's saved issue", async () => {
  const p = makeProject();
  const gh = fakeGh(join(p.root, "ghbin"), {
    issues: [7, 8].map(number => ({ id: 1000 + number, number, title: `issue ${number}`, body: "", state: "open" as const, labels: [], type: null, html_url: `https://github.com/o/r/issues/${number}` })),
  });
  appendFileSync(join(p.root, ".maestro", "config.yml"), "issue_tracker: {kind: github, repo: o/r}\n");
  const env = { PATH: `${dirname(gh.bin)}:${p.ctx().env.PATH}` };
  const run = (args: string[]) => maestro(p, ["issue", ...args], { env });
  assert.equal((await run(["relink", "8"])).code, 2, "no saved worktree is a usage error");
  p.store.muxState.set("worktree", p.root, JSON.stringify({ mux: "none", ref: null, links: [], issue: "#7" }));
  const relinked = await run(["relink", "--worktree", p.root, "8"]);
  assert.equal(relinked.code, 0, relinked.stderr);
  assert.deepEqual(relinked.json, { path: p.root, issue: "#8", previous: "#7" });
  assert.equal(JSON.parse(p.store.muxState.get("worktree", p.root)!).issue, "#8");
  assert.equal((await run(["relink"])).code, 2);
});
