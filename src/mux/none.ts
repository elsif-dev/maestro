import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { join } from "node:path";
import { procStart, signalGroup } from "../runner/procs.ts";
import type { Store } from "../store/store.ts";
import type { HostOpts, Multiplexer } from "./mux.ts";

/** The `none` pane ref: the runner's pid and its /proc start time (null if unreadable). */
export type NoneRef = { runId: string; n: number; pid: number; start: string | null };

const isRef = (r: unknown): r is NoneRef =>
  typeof r === "object" && r !== null && typeof (r as NoneRef).runId === "string" && typeof (r as NoneRef).pid === "number";

/**
 * No panes: the runner is started detached in its own session (setsid), with
 * its output going to `<runsDir>/<run>.<n>.view.log`. Liveness is answered
 * from the store: the attempt is alive until its exit is recorded, unless its
 * runner died without recording one.
 */
export function noneMux(o: { runsDir: string; store: Store }): Multiplexer {
  // Without a recorded start time the runner cannot be told apart from a reused pid: not definitely gone.
  const runnerUp = (r: NoneRef): boolean => r.start === null || procStart(r.pid) === r.start;

  return {
    name: "none",
    capabilities: new Set(),

    host(h: HostOpts): Promise<NoneRef> {
      const fd = openSync(join(o.runsDir, `${h.runId}.${h.n}.view.log`), "a");
      return new Promise<NoneRef>((resolve, reject) => {
        // detached: the child calls setsid(2), so it leads a new session and process group.
        const child = spawn(h.argv[0]!, h.argv.slice(1), { cwd: h.cwd, env: h.env, detached: true, stdio: ["ignore", fd, fd] });
        child.once("error", (e) => {
          closeSync(fd);
          reject(e);
        });
        child.once("spawn", () => {
          closeSync(fd);
          child.unref();
          resolve({ runId: h.runId, n: h.n, pid: child.pid!, start: procStart(child.pid!) });
        });
      });
    },

    async alive(ref) {
      if (!isRef(ref)) return false;
      // Look at the runner before the store: a runner records its exit before it dies.
      const up = runnerUp(ref);
      const a = o.store.getAttempt(ref.runId, ref.n);
      if (!a || a.exit_code !== undefined) return false;
      return up;
    },

    async close(ref) {
      if (!isRef(ref) || ref.start === null) return "gone";
      // The runner forwards TERM to the worker's group and records the exit.
      return signalGroup(ref.pid, "SIGTERM", ref.start) ? "closed" : "gone";
    },

    async label() {},
  };
}
