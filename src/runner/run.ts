import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, lstatSync, openSync, readFileSync, readSync, readdirSync, rmSync, fstatSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { dirname, join } from "node:path";
import { PANE_CLOSED } from "../dispatch/report.ts";
import type { AgentState, Multiplexer } from "../mux/mux.ts";
import { muxFor } from "../mux/select.ts";
import { runtimeFor, usageLine } from "../runtimes/index.ts";
import type { Store } from "../store/store.ts";
import { procStart, signalGroup } from "./procs.ts";

const POLL_MS = 250;
const KILL_AFTER_MS = 1000;
const SPAWN_FAILED = 127;
const STOP_EXIT_CODE = 137;

/** Paths Claude's sandbox is known to leave behind as 0-byte stubs in the worker's cwd. */
const CLAUDE_STUB_PATHS = [
  ".bashrc", ".bash_profile", ".profile", ".zshrc", ".zprofile",
  ".gitconfig", ".gitmodules", ".ripgreprc", ".mcp.json",
  ".idea", ".vscode",
  ".claude/agents", ".claude/commands", ".claude/hooks", ".claude/launch.json",
  ".claude/loop.md", ".claude/output-styles", ".claude/routines",
];

/** Stub paths that do not exist yet in `cwd`, snapshotted before the worker spawns. */
function missingClaudeStubs(cwd: string): string[] {
  return CLAUDE_STUB_PATHS.filter((p) => !existsSync(join(cwd, p)));
}

/** Removes any of `missing` that now exist as an empty file or an empty directory; never anything with content. */
function removeEmptyClaudeStubs(cwd: string, missing: string[]): void {
  for (const rel of missing) {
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

  const mux: Multiplexer = muxFor(attempt.mux === "cmux" ? "cmux" : "none", { runsDir: dirname(attempt.log_path), store, env: o.env ?? definedEnv() });
  let agentState: AgentState | undefined;
  const reportAgent = (ref: unknown, state: AgentState): void => {
    if (!mux.reportAgent || state === agentState) return;
    agentState = state;
    mux.reportAgent(ref, state).catch(() => { /* swallowed by the mux; this is just a guard */ });
  };

  const stdinPath = attempt.log_path.replace(/\.jsonl$/, ".stdin");
  const stdinData = stdinPath !== attempt.log_path && existsSync(stdinPath) ? readFileSync(stdinPath) : undefined;
  const logFd = openSync(attempt.log_path, "a");
  const view = new LiveView(attempt.log_path, attempt.runtime, o.view);
  view.line(`── started: ${run.role}@${attempt.tier} (${attempt.runtime}/${attempt.model})`);

  const stubsMissing = attempt.runtime === "claude" ? missingClaudeStubs(run.cwd) : [];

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
        if (cur?.pane_ref !== undefined) {
          const curRun = store.getRun(runId);
          reportAgent(cur.pane_ref, curRun?.status === "input_required" ? "blocked" : "working");
        }
        view.pump();
      } catch { /* a transient store error must not stop the supervisor */ }
    };

    // A HUP means the hosting pane/terminal went away; SIGINT/SIGTERM are an explicit kill.
    const onSignal = (sig: NodeJS.Signals): void => {
      try { requestStop(sig === "SIGHUP" ? PANE_CLOSED : `signal:${sig}`); } catch { terminate(); }
    };
    const handlers: [NodeJS.Signals, () => void][] = (["SIGHUP", "SIGINT", "SIGTERM"] as const).map((s) => [s, () => onSignal(s)]);
    for (const [s, h] of handlers) process.on(s, h);

    const finish = (code: number): void => {
      if (finished) return;
      finished = true;
      clearInterval(poll);
      clearTimeout(killTimer);
      for (const [s, h] of handlers) process.off(s, h);
      closeSync(logFd);
      const ref = store.getAttempt(runId, n)?.pane_ref;
      if (ref !== undefined) reportAgent(ref, "done");
      try { writeExit(code); } catch { /* resolved from whatever is stored */ }
      if (stubsMissing.length) removeEmptyClaudeStubs(run.cwd, stubsMissing);
      view.pump(true);
      view.line(`── exit: ${finalCode(code)}`);
      resolve(finalCode(code));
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
