#!/usr/bin/env node
import { spawn } from "node:child_process";
import { lstatSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, resolve, sep } from "node:path";
import { leaseDbPath } from "../../src/config/home.ts";
import { admit, newProof, readLeaseSummary, type LeaseDeps, type LeaseSummary } from "../../src/lease/db.ts";
import { bootId, procStart, readMounts } from "../../src/runner/procs.ts";

const ROOT = "/tmp/maestro-f6-signoff";
const HOME_PATH = "/tmp/maestro-f6-signoff/home";
const CHECKOUT = "/tmp/maestro-f6-signoff/checkout-a";
const MARKER = "/tmp/maestro-f6-signoff/.f6-lease-signoff-marker";
const PID_FILE = "/tmp/maestro-f6-signoff/holder.pid";
const MARKER_VALUE = "f6-lease-signoff-v1";
const RUN_ID = "f6-signoff-holder";
const LEASE_ENV = { MAESTRO_HOME: HOME_PATH, HOME: HOME_PATH };

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error ? String(error.code) : undefined;
}

function fail(reason: string): never {
  console.error(`Refusing ${reason}: ${ROOT}`);
  process.exit(1);
}

function inside(child: string, parent: string): boolean {
  const target = resolve(child);
  const base = resolve(parent);
  return target === base || target.startsWith(base.endsWith(sep) ? base : `${base}${sep}`);
}

/** Password-file home, used only to refuse the real ~/.maestro. Never a lease-path fallback. */
function realMaestroDir(): string {
  return resolve(userInfo().homedir, ".maestro");
}

function assertSafe(): string {
  let rootInfo;
  try {
    rootInfo = lstatSync(ROOT);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
    fail("missing sign-off root");
  }
  if (rootInfo.isSymbolicLink()) fail("symlinked sign-off root");
  if (!rootInfo.isDirectory()) fail("non-directory sign-off root");
  if (realpathSync(ROOT) !== ROOT) fail("unsafe resolved sign-off root");

  let markerInfo;
  try {
    markerInfo = lstatSync(MARKER);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
    fail("missing f6-lease-signoff-v1 marker");
  }
  if (markerInfo.isSymbolicLink()) fail("symlinked sign-off marker");
  const marker = readFileSync(MARKER, "utf8").trim();
  if (marker !== MARKER_VALUE) fail("invalid sign-off marker");

  const dbPath = leaseDbPath(LEASE_ENV, () => HOME_PATH);
  if (!inside(dbPath, ROOT)) fail("lease path outside sign-off root");
  for (const path of [HOME_PATH, dirname(dbPath), dbPath, PID_FILE]) {
    let listed;
    try {
      listed = lstatSync(path);
    } catch (error) {
      if (errorCode(error) === "ENOENT") continue;
      throw error;
    }
    if (listed.isSymbolicLink()) fail(`symlink at ${path}`);
    if (!inside(realpathSync(path), ROOT)) fail(`resolved path outside sign-off root (${path})`);
  }

  const forbidden = realMaestroDir();
  const checked = [ROOT, resolve(dbPath)];
  for (const path of [HOME_PATH, dbPath]) {
    try {
      checked.push(realpathSync(path));
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
    }
  }
  for (const path of checked) {
    if (inside(path, forbidden)) fail("path under the real ~/.maestro");
  }
  return dbPath;
}

function leaseDeps(): LeaseDeps {
  return {
    env: LEASE_ENV,
    homedir: () => HOME_PATH,
    now: () => Date.now(),
    procStart,
    bootId,
    readMounts,
    hostProbe: {
      load1: () => 0,
      freeMemBytes: () => 8 * 1024 ** 3,
      cores: () => 2,
    },
  };
}

function parseHolderPid(text: string): { pid: number; start: string } | undefined {
  const space = text.indexOf(" ");
  if (space <= 0) return undefined;
  const pid = Number(text.slice(0, space));
  const start = text.slice(space + 1).trim();
  if (!Number.isInteger(pid) || pid <= 0 || start.length === 0) return undefined;
  return { pid, start };
}

function writeHolderPid(pid: number, start: string): void {
  try {
    if (lstatSync(PID_FILE).isSymbolicLink()) fail("symlinked holder.pid");
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
  writeFileSync(PID_FILE, `${pid} ${start}\n`, { mode: 0o600 });
}

function killChild(pid: number, start: string | null): void {
  if (pid <= 1) return;
  const current = procStart(pid);
  if (current === null || start === null || current !== start) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if (errorCode(error) !== "ESRCH") throw error;
  }
}

function snapshot(dbPath: string, deps: LeaseDeps): LeaseSummary {
  try {
    if (lstatSync(dbPath).isSymbolicLink()) fail("symlink at lease database");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return { holders: [], queue: [] };
    throw error;
  }
  return readLeaseSummary(dbPath, deps);
}

function seed(): void {
  const dbPath = assertSafe();
  const deps = leaseDeps();
  const summary = snapshot(dbPath, deps);
  // Admit reclaims dead rows and promotes only live queued ones. A released waiter must not block seeding.
  if (summary.queue.some((row) => row.state === "queued") || summary.holders.some((row) => row.state === "granted" && row.run_id !== RUN_ID)) {
    console.error("refusing to seed: a live queue row exists or a live holder is not f6-signoff-holder");
    process.exit(1);
  }
  const seeded = summary.holders.find((row) => row.state === "granted" && row.run_id === RUN_ID);
  if (seeded) {
    const start = procStart(seeded.holder_pid);
    if (start !== null) {
      writeHolderPid(seeded.holder_pid, start);
      console.log("already seeded");
      console.log(`pid=${seeded.holder_pid} run_id=${RUN_ID} checkout=${CHECKOUT} lease=${dbPath}`);
      return;
    }
  }

  let spawned: { pid: number; start: string | null } | undefined;
  try {
    const child = spawn("sleep", ["600"], { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
    if (child.pid === undefined) throw new Error("sleep did not start");
    const start = procStart(child.pid);
    const systemBoot = bootId();
    spawned = { pid: child.pid, start };
    if (start === null || systemBoot === null) {
      throw new Error(start === null ? "sleep exited before its start token could be read" : "system boot id is unavailable");
    }
    const outcome = admit(dbPath, deps, {
      runId: RUN_ID,
      attemptN: 1,
      checkout: CHECKOUT,
      commands: [{ kind: "setup", command: "sleep 600" }],
      width: 1,
      rssBytes: 0,
      priority: 0,
      holder: { pid: child.pid, start, bootId: systemBoot },
      proof: newProof(),
      waitUntil: null,
    }, 1);
    if (outcome.ok !== "granted") throw new Error(`admit returned ${outcome.ok} for ${RUN_ID}`);
    writeHolderPid(child.pid, start);
    console.log(`pid=${child.pid} run_id=${RUN_ID} checkout=${CHECKOUT} lease=${dbPath}`);
    spawned = undefined;
  } catch (error) {
    if (spawned !== undefined) killChild(spawned.pid, spawned.start);
    throw error;
  }
}

function stop(): void {
  try {
    lstatSync(ROOT);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return;
    throw error;
  }
  assertSafe();
  let info;
  try {
    info = lstatSync(PID_FILE);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return;
    throw error;
  }
  if (info.isSymbolicLink()) fail("symlinked holder.pid");
  const parsed = parseHolderPid(readFileSync(PID_FILE, "utf8").trim());
  if (parsed === undefined || parsed.pid <= 1) {
    rmSync(PID_FILE, { force: true });
    return;
  }
  const start = procStart(parsed.pid);
  if (start === null || start !== parsed.start) {
    rmSync(PID_FILE, { force: true });
    return;
  }
  killChild(parsed.pid, parsed.start);
  rmSync(PID_FILE, { force: true });
}

function main(): void {
  const arg = process.argv[2];
  if (process.argv.length > 3 || (arg !== undefined && arg !== "--stop")) {
    console.error("Usage: node scripts/signoff/f6-lease-holder.ts [--stop]");
    process.exit(2);
  }
  if (arg === "--stop") stop();
  else seed();
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)) {
  try {
    main();
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
