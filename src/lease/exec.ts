import { spawn as childSpawn } from "node:child_process";
import { existsSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { randomBytes } from "node:crypto";
import { admitExplicit, newProof, releaseExplicit, type LeaseDeps } from "./db.ts";
import { backgroundReason } from "./hook.ts";
import { matchHeavyCommand, type ConfiguredCommand } from "./match.ts";
import { sizeExplicit, type HistoryReader } from "./size.ts";

const refusal = (reason: string) => `CPU lease was not granted immediately (${reason}). Nothing was queued. Call lease_acquire, then lease_poll until granted, run the command once, and lease_release. maestro lease exec does not wait.`;

export type LeaseExecOptions = {
  command: string; toolUseId?: string; configured: ConfiguredCommand[]; dbPath: string; leaseDeps: LeaseDeps;
  cap: number | undefined; sizeReader: HistoryReader; holder: { pid: number; start: string; bootId: string };
  runId: string | null; attemptN: number | null;
  /** F4 admission priority from the trusted run record (#235); defaults to routine. */
  priority?: 0 | 1;
  appendEvent: (event: { outcome: "granted" | "refused" | "denied"; command: string; toolUseId?: string }) => void;
  spawn: (file: string, args: string[], opts: { detached: boolean; stdio?: "inherit"; cwd?: string; env?: Record<string, string> }) => { pid: number; on(event: "exit" | "error", cb: (...args: never[]) => void): void };
  onSignal: (handler: (signal: NodeJS.Signals) => void) => void; bashExists: () => boolean;
  cwd?: string; env?: Record<string, string>;
};

export async function runLeaseExec(options: LeaseExecOptions): Promise<{ exitCode: number; stderr: string }> {
  const match = matchHeavyCommand(options.command, options.configured);
  if (!match.matched) return { exitCode: 0, stderr: "" };
  const commands = match.commands.map(item => item.command);
  const record = (outcome: "granted" | "refused" | "denied") => {
    for (const command of commands) {
      try { options.appendEvent({ outcome, command, ...(options.toolUseId ? { toolUseId: options.toolUseId } : {}) }); } catch { /* event recording is best effort */ }
    }
  };
  if (match.background) {
    record("denied");
    return { exitCode: 75, stderr: backgroundReason(commands.join(", ")) };
  }
  const sized = commands.map(command => sizeExplicit(command, options.cwd ?? "", options.sizeReader));
  const width = Math.max(...sized.map(item => item.width));
  const rssBytes = Math.max(...sized.map(item => item.rssBytes));
  const widest = sized.find(item => item.width === width)!;
  const ownerKey = `wrap:${randomBytes(16).toString("hex")}`;
  let admitted;
  try {
    admitted = admitExplicit(options.dbPath, options.leaseDeps, {
      ownerKey, checkout: options.cwd ?? "", command: widest.commands[0].command,
      commands: [{ kind: "explicit", command: widest.commands[0].command }], width, rssBytes, priority: options.priority ?? 0,
      runId: options.runId, attemptN: options.attemptN, holder: options.holder, proof: newProof(), waitUntil: null,
    }, options.cap, "immediate");
  } catch {
    record("refused");
    return { exitCode: 75, stderr: refusal("lease database unavailable") };
  }
  if (admitted.ok !== "granted") {
    record("refused");
    const reason = admitted.ok === "queued" ? "at capacity" : admitted.reason;
    return { exitCode: 75, stderr: refusal(reason) };
  }
  record("granted");
  const release = () => { try { releaseExplicit(options.dbPath, options.leaseDeps, admitted.id, ownerKey, options.cap); } catch { /* release receipt retry is handled by lease admission */ } };
  let child: ReturnType<LeaseExecOptions["spawn"]>;
  try {
    child = options.spawn(options.bashExists() ? "/bin/bash" : "/bin/sh", ["-c", options.command], {
      detached: true, stdio: "inherit", ...(options.cwd ? { cwd: options.cwd } : {}), ...(options.env ? { env: options.env } : {}),
    });
  } catch {
    release();
    return { exitCode: 1, stderr: "" };
  }
  let signalled: NodeJS.Signals | undefined;
  options.onSignal(signal => {
    if (signalled) return;
    signalled = signal;
    try { process.kill(-child.pid, signal); } catch { /* child may already have exited */ }
  });
  return await new Promise(resolve => {
    let done = false;
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (done) return;
      done = true;
      if (signal !== "SIGKILL") release();
      const effectiveSignal = signal ?? signalled;
      resolve({ exitCode: code ?? (effectiveSignal ? 128 + (osConstants.signals[effectiveSignal] ?? 0) : 1), stderr: "" });
    };
    child.on("error", () => finish(1, null));
    child.on("exit", (code, signal) => finish(code as number | null, signal as NodeJS.Signals | null));
  });
}

export const defaultLeaseExecRuntime = {
  spawn: childSpawn as unknown as LeaseExecOptions["spawn"],
  bashExists: () => existsSync("/bin/bash"),
};
