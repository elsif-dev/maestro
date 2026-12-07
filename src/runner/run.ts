import { spawn, type ChildProcess } from "node:child_process";
import { resolveLoginEnv } from "./login-env.ts";
import { PINNED_ENV } from "../runtimes/env.ts";
import { closeSync, existsSync, openSync, readFileSync, readSync, fstatSync, writeFileSync } from "node:fs";
import { constants as osConstants, homedir } from "node:os";
import { dirname, join } from "node:path";
import { PANE_CLOSED } from "../dispatch/report.ts";
import type { Runtime } from "../config/schema.ts";
import type { Multiplexer, MuxName } from "../mux/mux.ts";
import { muxFor } from "../mux/select.ts";
import { missingClaudeStubs, queueStubsPath, removeEmptyClaudeStubs } from "../runtimes/claude-stubs.ts";
import { runtimeFor, usageLine } from "../runtimes/index.ts";
import { isBusy } from "../store/sqlite.ts";
import type { Store } from "../store/store.ts";
import { bootId, procStart, readMounts, signalGroup } from "./procs.ts";
import { leaseDbPath } from "../config/home.ts";
import { adopt, readLeaseSummary, release, type LeaseDeps } from "../lease/db.ts";
import { accountExplicitPause, explicitPauseView } from "../lease/pause.ts";
import { fileURLToPath } from "node:url";
import { importAttemptSamples } from "./sample-import.ts";
import { realHostProbe } from "../routing/probe.ts";
import type { HostProbe } from "../routing/probe.ts";
import { failureReading } from "../dispatch/load-finalize.ts";
import { isPrepareWrapper, loadTrailPath } from "../dispatch/prepare.ts";

const POLL_MS = 250;
const KILL_AFTER_MS = 1000;
const RESULT_GRACE_MS = 2000;
const SPAWN_FAILED = 127;
const STOP_EXIT_CODE = 137;
/** How long to wait for a late-arriving `pane_ref` at exit: a fixed poll count on real
 *  timers, never the injected clock, so a stalled or backwards `now()` cannot hang it. */
const PANE_REF_POLL_MS = 50;
const PANE_REF_MAX_POLLS = 40;
const CRASH_REPORT_CAP_MS = 1000;
/** How long a store write the runner cannot lose (the worker's pid, its exit) keeps retrying while
 *  SQLite reports the store busy: wait's startup limit. Each try already blocks for the store's busy
 *  timeout; real time, not the injected clock, bounds the whole (#424). */
const BUSY_RETRY_MS = 60_000;
const BUSY_PAUSE_MS = 50;
const BUSY_PAUSE = new Int32Array(new SharedArrayBuffer(4));

/** Runs `write`, retrying while the store is busy: a lock held past one busy timeout (a slow fsync
 *  or checkpoint under load) must not crash the runner and orphan its worker (#424). */
function whileBusy<T>(write: () => T, budgetMs = BUSY_RETRY_MS): T {
  const until = Date.now() + budgetMs;
  for (;;) {
    try {
      return write();
    } catch (e) {
      if (!isBusy(e) || Date.now() >= until) throw e;
      Atomics.wait(BUSY_PAUSE, 0, 0, BUSY_PAUSE_MS);
    }
  }
}

function activeClaudeAttempts(store: Store, cwd: string, exceptRunId: string): boolean {
  return store.listRuns({ active: true }).some((run) => {
    if (run.id === exceptRunId || run.cwd !== cwd) return false;
    const latest = store.attempts(run.id).at(-1);
    if (latest?.runtime !== "claude" || latest.exit_code !== undefined || latest.ended_at !== undefined || latest.pid === undefined || latest.pid_start === undefined) return false;
    const start = procStart(latest.pid);
    return start !== null && start === String(latest.pid_start);
  });
}

/** Stub paths absent before spawn in each queue worktree named by a `queue_worktrees` tag; unreadable tags record nothing. */
function queueStubsAbsent(tag: string | undefined): Record<string, string[]> {
  if (tag === undefined) return {};
  let worktrees: unknown;
  try { worktrees = JSON.parse(tag); } catch { return {}; }
  if (!Array.isArray(worktrees)) return {};
  const absent: Record<string, string[]> = {};
  for (const wt of worktrees) {
    if (typeof wt === "string" && existsSync(wt)) absent[wt] = missingClaudeStubs(wt, false);
  }
  return absent;
}

export type RunOpts = {
  store: Store;
  runId: string;
  n: number;
  now: () => number;
  /** Where the live view goes (the runner's stdout under a mux). */
  view?: NodeJS.WritableStream;
  /** Used only to build the attempt's own mux from `attempt.mux` for agent registration; defaults to `process.env`. */
  env?: Record<string, string>;
  self?: [string, string];
  hostProbe?: HostProbe;
  leaseDeps?: LeaseDeps;
  /** How long a busy store write keeps retrying; defaults to BUSY_RETRY_MS. For tests. */
  busyRetryMs?: number;
};

/** `process.env` with its `string | undefined` values narrowed to defined ones. */
function definedEnv(): Record<string, string> {
  return Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined));
}

/**
 * Best-effort end event for a runner that is about to die from an
 * uncaught exception or rejection. Never throws or rejects; a `ref` that is not yet
 * known, or a mux without the `"agent"` capability, is simply a no-op. The caller
 * decides how long to wait for the returned promise before giving up.
 */
export function lifecycleEvents(runtime: Runtime): { spawn: string[]; blocked: string; resumed: string; end: string } {
  return runtime === "opencode"
    ? { spawn: ["session.created", "UserPromptSubmit"], blocked: "permission.asked", resumed: "UserPromptSubmit", end: "session.deleted" }
    : { spawn: ["SessionStart", "UserPromptSubmit"], blocked: "PermissionRequest", resumed: "UserPromptSubmit", end: "SessionEnd" };
}

export function reportCrash(mux: Multiplexer, ref: unknown, runtime: Runtime): Promise<void> {
  if (ref === undefined || !mux.capabilities.has("agent") || !mux.agentEvent) return Promise.resolve();
  return Promise.resolve().then(() => mux.agentEvent!(ref, { source: runtime, event: lifecycleEvents(runtime).end }))
    .then(() => undefined, () => undefined);
}

/**
 * Installs process-level handlers that, on an uncaught exception or unhandled
 * rejection, best-effort emit the end event (capped so a hung call can never
 * block the crash) before exiting 1. `enqueueEnd` lets a runner append the event
 * behind its pending lifecycle events. Returns a function that removes the handlers.
 */
export function installCrashHandlers(mux: Multiplexer, getRef: () => unknown, runtime: Runtime, enqueueEnd?: (ref: unknown) => Promise<void>): () => void {
  const onCrash = (err: unknown): void => {
    let reported: Promise<void>;
    try {
      const ref = getRef();
      reported = Promise.resolve(enqueueEnd ? enqueueEnd(ref) : reportCrash(mux, ref, runtime))
        .then(() => undefined, () => undefined);
    } catch {
      reported = Promise.resolve();
    }
    const capped = new Promise<void>((resolve) => setTimeout(resolve, CRASH_REPORT_CAP_MS));
    Promise.race([reported, capped]).then(() => {
      process.stderr.write(`maestro runner crashed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
      process.exit(1);
    });
  };
  process.on("uncaughtException", onCrash);
  process.on("unhandledRejection", onCrash);
  return () => {
    process.off("uncaughtException", onCrash);
    process.off("unhandledRejection", onCrash);
  };
}

/** Reads new complete lines from the log and renders them when an output stream is available. */
class LiveView {
  private offset = 0;
  private rest = "";
  private dead: boolean;
  private outputFailed = false;
  private readonly path: string;
  private readonly runtime: string;
  private readonly out?: NodeJS.WritableStream;
  private readonly onEvent: (event: unknown) => void;
  constructor(path: string, runtime: string, out: NodeJS.WritableStream | undefined, onEvent: (event: unknown) => void) {
    this.path = path;
    this.runtime = runtime;
    this.out = out;
    this.onEvent = onEvent;
    this.dead = false;
    out?.on("error", () => { this.outputFailed = true; });
  }

  line(line: string): void {
    if (!this.out || this.outputFailed) return;
    try { this.out.write(line + "\n"); } catch { this.outputFailed = true; }
  }

  pump(final = false): void {
    if (this.dead) return;
    try {
      const fd = openSync(this.path, "r");
      try {
        const size = fstatSync(fd).size;
        if (size > this.offset) {
          const buf = Buffer.alloc(size - this.offset);
          const got = readSync(fd, buf, 0, buf.length, this.offset);
          this.offset += got;
          this.rest += buf.subarray(0, got).toString("utf8");
        }
      } finally {
        closeSync(fd);
      }
      const lines = this.rest.split("\n");
      this.rest = final ? "" : (lines.pop() ?? "");
      const adapter = runtimeFor(this.runtime);
      for (const line of lines) {
        if (!line.trim()) continue;
        let ev: unknown;
        try { ev = JSON.parse(line); } catch { continue; }
        this.onEvent(ev);
        if (this.out && !this.outputFailed) for (const l of adapter.view(ev)) this.line(l);
      }
      if (final && this.out && !this.outputFailed) {
        const usage = usageLine(adapter.parse(readFileSync(this.path, "utf8")).tokens);
        if (usage) this.line(usage);
      }
    } catch {
      this.dead = true;
    }
  }
}

function exitCodeOf(code: number | null, signal: NodeJS.Signals | null): number {
  if (code !== null) return code;
  const num = signal ? osConstants.signals[signal] : undefined;
  return 128 + (num ?? 0);
}

/** Runs the attempt's argv in its own process group and records the outcome. Resolves to the exit code. */
export async function runAttempt(o: RunOpts): Promise<number> {
  const { store, runId, n, now } = o;
  const run = store.getRun(runId);
  const attempt = store.getAttempt(runId, n);
  if (!run || !attempt) throw new Error(`No such attempt: ${runId}/${n}`);
  importAttemptSamples(store, run, attempt);

  const writeExit = (code: number): void => {
    whileBusy(() => store.casAttempt(runId, n, { exit_code: undefined }, { exit_code: code, ended_at: now() }), o.busyRetryMs);
  };
  const finalCode = (fallback: number): number => store.getAttempt(runId, n)?.exit_code ?? fallback;

  const attemptEnv = attempt.env as Record<string, string>;
  const env = { ...(o.env ?? definedEnv()), ...attemptEnv };
  const sampleNames = ["MAESTRO_SAMPLE_NODE", "MAESTRO_SAMPLE_MAIN", "MAESTRO_SAMPLE_RUN", "MAESTRO_SAMPLE_ATTEMPT", "MAESTRO_SAMPLE_CHECKOUT"];
  const wrapped = isPrepareWrapper(attempt.argv);
  const spawnEnv: Record<string, string> = { ...attemptEnv };
  const hostProbe = o.hostProbe ?? realHostProbe();
  if (wrapped) {
    const self = o.self ?? [process.execPath, fileURLToPath(new URL(`../cli/main${import.meta.url.endsWith(".ts") ? ".ts" : ".js"}`, import.meta.url))] as [string, string];
    Object.assign(spawnEnv, { MAESTRO_SAMPLE_NODE: self[0], MAESTRO_SAMPLE_MAIN: self[1], MAESTRO_SAMPLE_RUN: runId,
      MAESTRO_SAMPLE_ATTEMPT: String(n), MAESTRO_SAMPLE_CHECKOUT: run.checkout });
    if (attempt.load_threshold !== undefined) Object.assign(spawnEnv, {
      MAESTRO_SAMPLE_LOAD_THRESHOLD: String(attempt.load_threshold),
      MAESTRO_SAMPLE_LOAD_TRAIL: loadTrailPath(attempt.log_path),
    });
  } else for (const name of sampleNames) delete spawnEnv[name];
  const leaseId = attemptEnv.MAESTRO_LEASE_ID;
  const leaseProof = attemptEnv.MAESTRO_LEASE_PROOF;
  const hasLease = leaseId !== undefined || leaseProof !== undefined;
  const productionLeaseDeps: LeaseDeps = {
    env, homedir, now,
    procStart,
    bootId,
    readMounts,
    hostProbe,
  };
  const leaseDeps = o.leaseDeps ?? productionLeaseDeps;

  // A stop (or never-started) recorded before this runner ever spawned means it has
  // nothing to do: starting the worker just to send it TERM a moment later is pointless.
  if (attempt.exit_code !== undefined) return attempt.exit_code;
  if (attempt.stop_requested_at !== undefined) {
    writeExit(STOP_EXIT_CODE);
    return finalCode(STOP_EXIT_CODE);
  }

  if (hasLease) {
    const id = Number(leaseId);
    const dbPath = leaseDbPath(env, homedir);
    const updated = leaseId !== undefined && leaseProof !== undefined && Number.isSafeInteger(id) && id > 0
      && adopt(dbPath, leaseDeps, id, leaseProof, process.pid).updated;
    if (!updated) {
      store.casAttempt(runId, n, { exit_code: undefined }, {
        exit_code: 127, ended_at: now(), stop_reason: "lease lost",
      });
      store.casRun(runId, {}, { lease_wait_until: null });
      return finalCode(127);
    }
  }

  const mux: Multiplexer = muxFor(attempt.mux === "cmux" || attempt.mux === "herdr" ? attempt.mux as MuxName : "none", { runsDir: dirname(attempt.log_path), store, env: o.env ?? definedEnv() });

  // Events are chained so a slow call cannot finish after a later one.
  const runtime = attempt.runtime as Runtime;
  const events = lifecycleEvents(runtime);
  let agentState: "working" | "blocked" | "done" | undefined;
  let crashing = false;
  let agentChain: Promise<void> = Promise.resolve();
  const queueAgentEvent = (ref: unknown, event: string): Promise<void> => {
    agentChain = agentChain.then(() => mux.agentEvent?.(ref, { source: runtime, event })).catch(() => { /* swallowed by the mux; this is just a guard */ });
    return agentChain;
  };
  // The first events establish identity and working, even if `desired()` would already say otherwise
  // (e.g. the run was already `input_required` the instant the ref appeared): `desired()`
  // is still checked right after, so a true `blocked` start still follows immediately.
  const syncAgentState = (ref: unknown | undefined, desired: () => "working" | "blocked" | "done"): void => {
    if (crashing || ref === undefined || !mux.capabilities.has("agent")) return;
    if (agentState === undefined) {
      agentState = "working";
      for (const event of events.spawn) queueAgentEvent(ref, event);
    }
    const want = desired();
    if (want !== agentState) {
      agentState = want;
      queueAgentEvent(ref, want === "blocked" ? events.blocked : want === "done" ? events.end : events.resumed);
    }
  };

  const stdinPath = attempt.log_path.replace(/\.jsonl$/, ".stdin");
  const stdinData = stdinPath !== attempt.log_path && existsSync(stdinPath) ? readFileSync(stdinPath) : undefined;
  const logFd = openSync(attempt.log_path, "a");
  let onEvent: (event: unknown) => void = () => {};
  const view = new LiveView(attempt.log_path, attempt.runtime, o.view, (event) => onEvent(event));
  view.line(`── started: ${run.role}@${attempt.tier} (${attempt.runtime}/${attempt.model})`);

  const stubsMissing = attempt.runtime === "claude"
    ? missingClaudeStubs(run.cwd, activeClaudeAttempts(store, run.cwd, runId))
    : [];
  // The worker's sandbox also mounts stubs in each queue worktree on --add-dir; record which were absent so
  // worktree_status can leave out only those, and clean them up like the cwd's.
  const queueStubs = attempt.runtime === "claude" ? queueStubsAbsent(run.tags.queue_worktrees) : {};
  if (Object.keys(queueStubs).length) writeFileSync(queueStubsPath(attempt.log_path), JSON.stringify(queueStubs));

  const releaseLease = (): void => {
    if (!hasLease || leaseProof === undefined) return;
    try { release(leaseDbPath(env, homedir), leaseDeps, leaseProof); } catch { /* cleanup is best effort */ }
  };

  // Prepare and the worker resolve tools for the worktree they run in, as the worker's
  // own interactive shell does, not with the dispatcher's toolchain PATH (#327).
  // Vars the config's `env:` set (#379) keep their values; the marker itself never reaches the worker.
  const pinned = (spawnEnv[PINNED_ENV] ?? "").split(",").filter(Boolean);
  delete spawnEnv[PINNED_ENV];
  Object.assign(spawnEnv, resolveLoginEnv(spawnEnv, run.cwd, { node: process.execPath, keep: pinned }));
  let child: ChildProcess;
  try {
    child = spawn(attempt.argv[0]!, attempt.argv.slice(1), {
      cwd: run.cwd,
      env: spawnEnv,
      detached: true,
      stdio: [stdinData ? "pipe" : "ignore", logFd, logFd] as const,
    });
  } catch {
    releaseLease();
    closeSync(logFd);
    writeExit(SPAWN_FAILED);
    view.line(`── exit: ${finalCode(SPAWN_FAILED)}`);
    return finalCode(SPAWN_FAILED);
  }

  return await new Promise<number>((resolve) => {
    let start: string | null = null;
    let terminating = false;
    let finished = false;
    let killTimer: NodeJS.Timeout | undefined;
    let resultTimer: NodeJS.Timeout | undefined;
    let endedAfterResult = false;
    let poll: NodeJS.Timeout | undefined;

    const signal = (sig: NodeJS.Signals): void => {
      const pid = child.pid;
      if (pid === undefined) return;
      if (start !== null) signalGroup(pid, sig, start);
      else {
        try { process.kill(-pid, sig); } catch { /* group gone */ }
      }
    };

    const terminate = (): void => {
      if (terminating || finished) return;
      terminating = true;
      signal("SIGTERM");
      killTimer = setTimeout(() => signal("SIGKILL"), KILL_AFTER_MS);
    };

    let endsSession: ((event: unknown) => boolean) | undefined;
    try { endsSession = runtimeFor(attempt.runtime).sessionEnd?.(); } catch { /* unknown runtime: never ends early */ }
    onEvent = (event) => {
      if (resultTimer || !endsSession) return;
      let ends: boolean;
      try { ends = endsSession(event); }
      catch { return; }
      if (!ends) return;
      resultTimer = setTimeout(() => {
        if (finished) return;
        if (store.getAttempt(runId, n)?.stop_requested_at === undefined) endedAfterResult = true;
        terminate();
      }, RESULT_GRACE_MS);
    };

    const requestStop = (reason: string): void => {
      const at = now();
      store.casAttempt(runId, n, { stop_requested_at: undefined }, {
        stop_requested_at: at, stop_reason: reason,
        ...(reason === "timeout" ? failureReading(hostProbe, attempt.load_threshold, at) : {}),
      });
      terminate();
    };

    const tick = (): void => {
      if (finished) return;
      try {
        const cur = store.getAttempt(runId, n);
        importAttemptSamples(store, run, attempt);
        if (cur?.stop_requested_at !== undefined) terminate();
        else {
          try {
            const summary = readLeaseSummary(leaseDbPath(env, homedir), leaseDeps);
            accountExplicitPause(store, runId, n, explicitPauseView(summary, runId, n), now());
          } catch { /* a lease snapshot failure must not suppress the stored deadline */ }
          const deadline = store.getRun(runId)?.deadline_at;
          if (deadline !== undefined && now() >= deadline) requestStop("timeout");
        }
        syncAgentState(cur?.pane_ref, () => (store.getRun(runId)?.status === "input_required" ? "blocked" : "working"));
        view.pump();
      } catch { /* a transient store error must not stop the supervisor */ }
    };

    // A HUP means the hosting pane/terminal went away; SIGINT/SIGTERM are an explicit kill.
    const onSignal = (sig: NodeJS.Signals): void => {
      try { requestStop(sig === "SIGHUP" ? PANE_CLOSED : `signal:${sig}`); } catch { terminate(); }
    };
    const handlers: [NodeJS.Signals, () => void][] = (["SIGHUP", "SIGINT", "SIGTERM"] as const).map((s) => [s, () => onSignal(s)]);
    for (const [s, h] of handlers) process.on(s, h);

    // A crash this runner never recovers from: emit best-effort end before it brings the process down.
    const uninstallCrashHandlers = installCrashHandlers(mux, () => store.getAttempt(runId, n)?.pane_ref, runtime, (ref) => {
      crashing = true;
      if (ref === undefined || !mux.capabilities.has("agent") || !mux.agentEvent) return Promise.resolve();
      return queueAgentEvent(ref, events.end);
    });

    // Resolves once the pane_ref is known, polling briefly for one that arrives just
    // after the worker exits (the dispatcher's own write can lag a very fast exit).
    // Bounded by a fixed poll count on real timers, not `now()`: a frozen or backwards
    // injected clock must never make this (and so the attempt's recorded exit) hang.
    const waitForPaneRef = (): Promise<unknown> => new Promise((res) => {
      let polls = 0;
      const check = (): void => {
        const ref = store.getAttempt(runId, n)?.pane_ref;
        if (ref !== undefined || polls >= PANE_REF_MAX_POLLS) { res(ref); return; }
        polls += 1;
        setTimeout(check, PANE_REF_POLL_MS);
      };
      check();
    });

    const finish = (code: number): void => {
      if (finished) return;
      finished = true;
      clearInterval(poll);
      clearTimeout(killTimer);
      clearTimeout(resultTimer);
      for (const [s, h] of handlers) process.off(s, h);
      uninstallCrashHandlers();
      closeSync(logFd);
      try {
        const summary = readLeaseSummary(leaseDbPath(env, homedir), leaseDeps);
        accountExplicitPause(store, runId, n, explicitPauseView(summary, runId, n), now(), { finish: true });
      } catch { /* finishing the attempt must proceed if pause accounting is unavailable */ }
      const settle = (): void => {
        if (stubsMissing.length && !activeClaudeAttempts(store, run.cwd, runId)) removeEmptyClaudeStubs(run.cwd, stubsMissing);
        for (const [wt, missing] of Object.entries(queueStubs)) {
          if (!activeClaudeAttempts(store, wt, runId)) removeEmptyClaudeStubs(wt, missing);
        }
        view.pump(true);
        view.line(`── exit: ${finalCode(code)}`);
        resolve(finalCode(code));
      };
      const ref = store.getAttempt(runId, n)?.pane_ref;
      if (ref !== undefined || !mux.capabilities.has("agent")) {
        syncAgentState(ref, () => "done");
        try { writeExit(code); } catch { /* resolved from whatever is stored */ }
        void agentChain.then(settle, settle);
      } else {
        // Only a mux that can actually use the ref is worth waiting on: give the
        // dispatcher's pane_ref write a chance to land before giving up on it.
        waitForPaneRef().then((lateRef) => {
          syncAgentState(lateRef, () => "done");
          try { writeExit(code); } catch { /* resolved from whatever is stored */ }
          void agentChain.then(settle, settle);
        });
      }
    };

    child.on("error", () => {
      // spawn failed (ENOENT, EACCES, bad cwd); there is no process to clean up
      releaseLease();
      finish(SPAWN_FAILED);
    });

    child.on("exit", (code, sig) => {
      importAttemptSamples(store, run, attempt);
      releaseLease();
      // The leader is gone; sweep stragglers in its group before the pgid can be reused.
      if (child.pid !== undefined) {
        try { process.kill(-child.pid, "SIGKILL"); } catch { /* none left */ }
      }
      finish(endedAfterResult && store.getAttempt(runId, n)?.stop_requested_at === undefined ? 0 : exitCodeOf(code, sig));
    });

    if (child.pid !== undefined) {
      start = procStart(child.pid);
      try {
        whileBusy(() => store.casAttempt(runId, n, { pid: undefined }, {
          pid: child.pid,
          pgid: child.pid,
          ...(start !== null ? { pid_start: Number(start) } : {}),
          started_at: now(),
        }), o.busyRetryMs);
      } catch {
        // Unrecorded, the worker would run on with nobody able to stop it: end it, and its exit finishes the attempt.
        signal("SIGKILL");
        return;
      }
      if (stdinData && child.stdin) {
        child.stdin.on("error", () => {});
        child.stdin.end(stdinData);
      }
      tick();
      poll = setInterval(tick, POLL_MS);
    }
  });
}
