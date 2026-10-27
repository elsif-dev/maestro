import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, lstatSync, openSync, readFileSync, readSync, readdirSync, rmSync, fstatSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { dirname, join } from "node:path";
import { PANE_CLOSED } from "../dispatch/report.ts";
import type { Runtime } from "../config/schema.ts";
import type { Multiplexer, MuxName } from "../mux/mux.ts";
import { muxFor } from "../mux/select.ts";
import { runtimeFor, usageLine } from "../runtimes/index.ts";
import type { Store } from "../store/store.ts";
import { procStart, signalGroup } from "./procs.ts";

const POLL_MS = 250;
const KILL_AFTER_MS = 1000;
const SPAWN_FAILED = 127;
const STOP_EXIT_CODE = 137;
/** How long to wait for a late-arriving `pane_ref` at exit: a fixed poll count on real
 *  timers, never the injected clock, so a stalled or backwards `now()` cannot hang it. */
const PANE_REF_POLL_MS = 50;
const PANE_REF_MAX_POLLS = 40;
const CRASH_REPORT_CAP_MS = 1000;

/** Mirrors Claude's sandbox mountpoints, verified on 2.1.310. */
const CLAUDE_STUB_PATHS = [
  ".bashrc", ".bash_profile", ".profile", ".zshrc", ".zprofile",
  ".gitconfig", ".gitmodules", ".ripgreprc", ".mcp.json",
  ".idea", ".vscode",
  ".claude/agents", ".claude/commands", ".claude/hooks", ".claude/launch.json",
  ".claude/loop.md", ".claude/output-styles", ".claude/routines", ".claude/scheduled_tasks.json",
  ".claude/settings.json", ".claude/settings.local.json", ".claude/skills", ".claude/workflows",
];

function activeClaudeAttempts(store: Store, cwd: string, exceptRunId: string): boolean {
  return store.listRuns({ active: true }).some((run) => {
    if (run.id === exceptRunId || run.cwd !== cwd) return false;
    const latest = store.attempts(run.id).at(-1);
    if (latest?.runtime !== "claude" || latest.exit_code !== undefined || latest.ended_at !== undefined || latest.pid === undefined || latest.pid_start === undefined) return false;
    const start = procStart(latest.pid);
    return start !== null && start === String(latest.pid_start);
  });
}

/** Reject paths that would traverse a symlink or non-directory before reaching the final component. */
function hasRealParents(cwd: string, rel: string, allowMissing: boolean): boolean {
  const parents = rel.split("/").slice(0, -1);
  let current = cwd;
  for (const parent of parents) {
    current = join(current, parent);
    try { if (!lstatSync(current).isDirectory()) return false; }
    catch (error) { return allowMissing && (error as NodeJS.ErrnoException).code === "ENOENT"; }
  }
  return true;
}

/** Stub paths absent before spawn, plus empty mountpoints from another active Claude attempt. */
function missingClaudeStubs(cwd: string, includeEmpty: boolean): string[] {
  return CLAUDE_STUB_PATHS.filter((rel) => {
    if (!hasRealParents(cwd, rel, true)) return false;
    const p = join(cwd, rel);
    let st;
    try { st = lstatSync(p); } catch { return true; }
    if (!includeEmpty) return false;
    try { return (st.isFile() && st.size === 0) || (st.isDirectory() && readdirSync(p).length === 0); }
    catch { return false; }
  });
}

/** Removes any of `missing` that now exist as an empty file or an empty directory; never anything with content. */
function removeEmptyClaudeStubs(cwd: string, missing: string[]): void {
  for (const rel of missing) {
    if (!hasRealParents(cwd, rel, false)) continue;
    const p = join(cwd, rel);
    let st;
    try { st = lstatSync(p); } catch { continue; }
    try {
      if (st.isFile() && st.size === 0) rmSync(p);
      else if (st.isDirectory() && readdirSync(p).length === 0) rmSync(p, { recursive: true });
    } catch { /* best-effort cleanup */ }
  }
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

/** Reads new complete lines from the log and renders them; any failure disables the view. */
class LiveView {
  private offset = 0;
  private rest = "";
  private dead: boolean;
  private outputFailed = false;
  private readonly path: string;
  private readonly runtime: string;
  private readonly out?: NodeJS.WritableStream;
  constructor(path: string, runtime: string, out?: NodeJS.WritableStream) {
    this.path = path;
    this.runtime = runtime;
    this.out = out;
    this.dead = !out;
    out?.on("error", () => { this.outputFailed = true; this.dead = true; });
  }

  line(line: string): void {
    if (!this.out || this.outputFailed) return;
    try { this.out.write(line + "\n"); } catch { this.outputFailed = true; this.dead = true; }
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
        for (const l of adapter.view(ev)) this.out!.write(l + "\n");
      }
      if (final) {
        const usage = usageLine(adapter.parse(readFileSync(this.path, "utf8")).tokens);
        if (usage) this.out!.write(usage + "\n");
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

  const writeExit = (code: number): void => {
    store.casAttempt(runId, n, { exit_code: undefined }, { exit_code: code, ended_at: now() });
  };
  const finalCode = (fallback: number): number => store.getAttempt(runId, n)?.exit_code ?? fallback;

  // A stop (or never-started) recorded before this runner ever spawned means it has
  // nothing to do: starting the worker just to send it TERM a moment later is pointless.
  if (attempt.exit_code !== undefined) return attempt.exit_code;
  if (attempt.stop_requested_at !== undefined) {
    writeExit(STOP_EXIT_CODE);
    return finalCode(STOP_EXIT_CODE);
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
  const view = new LiveView(attempt.log_path, attempt.runtime, o.view);
  view.line(`── started: ${run.role}@${attempt.tier} (${attempt.runtime}/${attempt.model})`);

  const stubsMissing = attempt.runtime === "claude"
    ? missingClaudeStubs(run.cwd, activeClaudeAttempts(store, run.cwd, runId))
    : [];

  let child: ChildProcess;
  try {
    child = spawn(attempt.argv[0]!, attempt.argv.slice(1), {
      cwd: run.cwd,
      env: attempt.env,
      detached: true,
      stdio: [stdinData ? "pipe" : "ignore", logFd, logFd] as const,
    });
  } catch {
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

    const requestStop = (reason: string): void => {
      store.casAttempt(runId, n, { stop_requested_at: undefined }, { stop_requested_at: now(), stop_reason: reason });
      terminate();
    };

    const tick = (): void => {
      if (finished) return;
      try {
        const cur = store.getAttempt(runId, n);
        if (cur?.stop_requested_at !== undefined) terminate();
        else if (now() >= run.deadline_at) requestStop("timeout");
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
      for (const [s, h] of handlers) process.off(s, h);
      uninstallCrashHandlers();
      closeSync(logFd);
      const settle = (): void => {
        if (stubsMissing.length && !activeClaudeAttempts(store, run.cwd, runId)) removeEmptyClaudeStubs(run.cwd, stubsMissing);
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
      finish(SPAWN_FAILED);
    });

    child.on("exit", (code, sig) => {
      // The leader is gone; sweep stragglers in its group before the pgid can be reused.
      if (child.pid !== undefined) {
        try { process.kill(-child.pid, "SIGKILL"); } catch { /* none left */ }
      }
      finish(exitCodeOf(code, sig));
    });

    if (child.pid !== undefined) {
      start = procStart(child.pid);
      store.casAttempt(runId, n, { pid: undefined }, {
        pid: child.pid,
        pgid: child.pid,
        ...(start !== null ? { pid_start: Number(start) } : {}),
        started_at: now(),
      });
      if (stdinData && child.stdin) {
        child.stdin.on("error", () => {});
        child.stdin.end(stdinData);
      }
      tick();
      poll = setInterval(tick, POLL_MS);
    }
  });
}
