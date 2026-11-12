#!/usr/bin/env node
import { spawn } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, resolve, sep } from "node:path";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { leaseDbPath } from "../../src/config/home.ts";
import { admit, newProof, type LeaseDeps } from "../../src/lease/db.ts";
import { mintToken } from "../../src/inbox/tokens.ts";
import { createWorkerServer } from "../../src/mcp/worker.ts";
import { bootId, procStart, readMounts } from "../../src/runner/procs.ts";
import { openStore } from "../../src/store/sqlite.ts";
import type { Run } from "../../src/store/store.ts";

const ROOT = "/tmp/maestro-f7-signoff";
const HOME_PATH = `${ROOT}/home`;
const CHECKOUT = `${ROOT}/checkout`;
const MARKER = `${ROOT}/.f7-explicit-wait-marker`;
const PID_FILE = `${ROOT}/holder.pid`;
const TOKEN_FILE = `${ROOT}/worker.token`;
const MARKER_VALUE = "f7-explicit-wait-v1";
const RUN_ID = "f7-signoff-run";
const ENV = { MAESTRO_HOME: HOME_PATH, HOME: HOME_PATH, MAESTRO_LEASE_CAPACITY: "1" };

function code(e: unknown): string | undefined { return typeof e === "object" && e !== null && "code" in e ? String(e.code) : undefined; }
function refuse(why: string): never { console.error(`Refusing ${why}: ${ROOT}`); process.exit(1); }
function inside(path: string, parent: string): boolean {
  const p = resolve(path); const base = resolve(parent);
  return p === base || p.startsWith(base.endsWith(sep) ? base : `${base}${sep}`);
}
function assertHome(): void {
  if (process.env.MAESTRO_HOME === undefined) refuse("MAESTRO_HOME is unset");
  const supplied = resolve(process.env.MAESTRO_HOME);
  let cursor = supplied;
  const suffix: string[] = [];
  while (true) {
    try {
      if (lstatSync(cursor).isSymbolicLink()) refuse("MAESTRO_HOME contains a symlink");
      const actual = resolve(realpathSync(cursor), ...suffix);
      if (actual !== HOME_PATH || inside(actual, resolve(userInfo().homedir, ".maestro"))) refuse("MAESTRO_HOME is outside the required sign-off home");
      break;
    } catch (e) {
      if (code(e) !== "ENOENT") throw e;
      const parent = dirname(cursor);
      if (parent === cursor) refuse("MAESTRO_HOME does not resolve");
      suffix.unshift(cursor.slice(parent.length + 1));
      cursor = parent;
    }
  }
}
function assertTree(): void {
  if (lstatSync(ROOT).isSymbolicLink() || realpathSync(ROOT) !== ROOT) refuse("unsafe sign-off root");
  let marker: string;
  try { if (lstatSync(MARKER).isSymbolicLink()) refuse("symlinked marker"); marker = readFileSync(MARKER, "utf8").trim(); }
  catch (e) { if (code(e) === "ENOENT") refuse("missing marker"); throw e; }
  if (marker !== MARKER_VALUE) refuse("invalid marker");
  for (const path of [HOME_PATH, CHECKOUT, joinPath(CHECKOUT, ".maestro"), PID_FILE, TOKEN_FILE]) {
    try { if (lstatSync(path).isSymbolicLink() || !inside(realpathSync(path), ROOT)) refuse(`unsafe path ${path}`); }
    catch (e) { if (code(e) !== "ENOENT") throw e; }
  }
  if (inside(ROOT, resolve(userInfo().homedir, ".maestro"))) refuse("root under real ~/.maestro");
}
function joinPath(a: string, b: string): string { return `${a}/${b}`; }
function deps(): LeaseDeps {
  return { env: ENV, homedir: () => HOME_PATH, now: () => Date.now(), procStart, bootId, readMounts,
    hostProbe: { load1: () => 0, cores: () => 2, freeMemBytes: () => 8 * 1024 ** 3 } };
}
function parsePid(): { pid: number; start: string } | undefined {
  try {
    if (lstatSync(PID_FILE).isSymbolicLink()) refuse("symlinked pid file");
    const [pidText, start] = readFileSync(PID_FILE, "utf8").trim().split(" ");
    const pid = Number(pidText);
    return Number.isSafeInteger(pid) && pid > 1 && start ? { pid, start } : undefined;
  } catch (e) { if (code(e) === "ENOENT") return undefined; throw e; }
}
function stopRecorded(): void {
  const recorded = parsePid();
  if (!recorded || procStart(recorded.pid) !== recorded.start) return;
  try { process.kill(recorded.pid, "SIGKILL"); } catch (e) { if (code(e) !== "ESRCH") throw e; }
}
function makeRun(store: ReturnType<typeof openStore>): void {
  const now = Date.now();
  const run: Run = { id: RUN_ID, role: "docs", requested_tier: "signoff", label: "F7 sign-off", tags: {},
    brief_path: `${CHECKOUT}/brief.md`, checkout: CHECKOUT, cwd: CHECKOUT, timeout_s: 2, deadline_at: now - 1_000,
    created_at: now - 10_000, status: "running" };
  store.insertRun(run);
  store.insertAttempt({ run_id: RUN_ID, n: 1, tier: "signoff", runtime: "codex", model: "gpt-6-luna", argv: [], env: {}, mux: "none",
    launched_at: now - 5_000, pid: Number(parsePid()?.pid), pid_start: Number(parsePid()?.start), started_at: now - 5_000, log_path: `${ROOT}/attempt.log` });
}
function linked(server: { connect(t: unknown): Promise<void> }) {
  const [client, transport] = InMemoryTransport.createLinkedPair();
  const pending = new Map<number, (m: any) => void>();
  client.onmessage = (m: any) => { if ("id" in m) pending.get(Number(m.id))?.(m); };
  let seq = 0;
  const request = (method: string, params: unknown) => new Promise<any>((resolveRequest) => {
    const id = ++seq; pending.set(id, resolveRequest); void client.send({ jsonrpc: "2.0", id, method, params });
  });
  return { client, start: async () => { await server.connect(transport); const init = await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "f7-signoff", version: "1" } }); if (!init.result) throw new Error(JSON.stringify(init)); await client.send({ jsonrpc: "2.0", method: "notifications/initialized" }); }, call: (name: string, args: unknown) => request("tools/call", { name, arguments: args }) };
}
async function workerCall(store: ReturnType<typeof openStore>, token: string, tool: string, args: unknown): Promise<any> {
  const server = createWorkerServer({ store, token, now: () => Date.now(), runsDir: `${ROOT}/runs`, askWaitMs: 1000,
    env: ENV, lease: { dbPath: leaseDbPath(ENV, () => HOME_PATH), leaseDeps: deps(), cap: 1, maxWaitS: undefined, sizeReader: () => [] } });
  const client = linked(server); await client.start();
  try {
    const result = await client.call(tool, args);
    if (result.error || result.result?.isError) throw new Error(result.result?.content?.[0]?.text ?? JSON.stringify(result));
    return result.result?.structuredContent;
  } finally { client.client.close(); }
}
function reset(): void {
  try { lstatSync(ROOT); } catch (e) { if (code(e) === "ENOENT") return; throw e; }
  assertTree(); stopRecorded(); rmSync(ROOT, { recursive: true, force: true });
}
async function seed(): Promise<void> {
  assertHome(); reset();
  mkdirSync(HOME_PATH, { recursive: true, mode: 0o700 });
  mkdirSync(`${CHECKOUT}/.maestro`, { recursive: true });
  writeFileSync(MARKER, `${MARKER_VALUE}\n`, { mode: 0o600 });
  writeFileSync(`${CHECKOUT}/.maestro/config.yml`, `version: 1\nmultiplexer: none\ntiers:\n  - name: signoff\n    runtime: codex\n    models: [gpt-6-luna]\n    context: 200000\n    price: {input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125}\nworkflow: {}\nroles:\n  docs:\n    description: Sign-off docs\n    access: docs\n    default_tier: signoff\n    prompt: Sign-off fixture\n  merge-queue:\n    default_tier: signoff\n    models: [signoff]\n`);
  writeFileSync(`${CHECKOUT}/README.md`, "F7 sign-off fixture\n");
  const git = (args: string[]) => { const r = spawn("git", args, { cwd: CHECKOUT, stdio: "ignore", env: { ...process.env, GIT_AUTHOR_NAME: "Maestro Sign-off", GIT_AUTHOR_EMAIL: "maestro-signoff@example.invalid", GIT_COMMITTER_NAME: "Maestro Sign-off", GIT_COMMITTER_EMAIL: "maestro-signoff@example.invalid", GIT_CONFIG_NOSYSTEM: "1" } }); return new Promise<void>((ok, no) => { r.once("error", no); r.once("exit", (n) => n === 0 ? ok() : no(new Error(`git ${args[0]} exited ${n}`))); }); };
  await git(["init", "-q"]); await git(["add", "README.md", ".maestro/config.yml"]); await git(["-c", "commit.gpgsign=false", "commit", "-q", "-m", "F7 sign-off fixture"]);
  const child = spawn("sleep", ["600"], { detached: true, stdio: "ignore" }); child.unref();
  if (!child.pid) throw new Error("sleep did not start");
  let start: string | null = null;
  try {
    start = procStart(child.pid); const boot = bootId();
    if (!start || !boot) throw new Error("could not read sleep identity");
    writeFileSync(PID_FILE, `${child.pid} ${start}\n`, { mode: 0o600 });
    const leasePath = leaseDbPath(ENV, () => HOME_PATH); const leaseDeps = deps();
    const holder = admit(leasePath, leaseDeps, { runId: "f7-prefix-holder", attemptN: 1, checkout: CHECKOUT, commands: [{ kind: "setup", command: "sleep 600" }], width: 1, rssBytes: 0, priority: 0, holder: { pid: child.pid, start, bootId: boot }, proof: newProof(), waitUntil: null }, 1);
    if (holder.ok !== "granted") throw new Error(`prefix holder admission: ${holder.ok}`);
    const store = openStore(`${CHECKOUT}/.maestro/maestro.db`);
    try {
      makeRun(store);
      const token = mintToken(store, RUN_ID, Date.now()); writeFileSync(TOKEN_FILE, token, { mode: 0o600 });
      const queued = await workerCall(store, token, "lease_acquire", { command: "npm run test:quiet" });
      if (queued?.state !== "queued" || typeof queued.lease_id !== "number") throw new Error(`explicit request was not queued: ${JSON.stringify(queued)}`);
      console.log(`run_id=${RUN_ID}`); console.log(`lease_id=${queued.lease_id}`);
    } finally { store.close(); }
  } catch (e) {
    try {
      if (start === null) child.kill("SIGKILL");
      else if (procStart(child.pid) === start) process.kill(child.pid, "SIGKILL");
    } catch { /* Preserve the seeding error; the identity check prevents signalling a reused pid. */ }
    throw e;
  }
}
async function cancel(leaseId: string | undefined): Promise<void> {
  assertHome(); assertTree();
  const id = Number(leaseId); if (!Number.isSafeInteger(id) || id <= 0) throw new Error("Usage: cancel <lease-id>");
  const token = readFileSync(TOKEN_FILE, "utf8"); const store = openStore(`${CHECKOUT}/.maestro/maestro.db`);
  try { console.log(JSON.stringify(await workerCall(store, token, "lease_cancel", { lease_id: id }))); }
  finally { store.close(); }
}
async function main(): Promise<void> {
  const [command, arg, extra] = process.argv.slice(2);
  if (extra !== undefined || !["seed", "cancel", "reset"].includes(command ?? "")) throw new Error("Usage: f7-explicit-wait.ts seed | cancel <lease-id> | reset");
  if (command === "reset") { assertHome(); reset(); return; }
  if (command === "seed") { await seed(); return; }
  await cancel(arg);
}
if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)) {
  void main().catch((e) => { console.error(e); process.exitCode = 1; });
}
