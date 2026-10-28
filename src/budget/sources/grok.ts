import { spawn as spawnProcess } from "node:child_process";
import type { BudgetSource } from "../source.ts";
import { configured } from "./configured.ts";

export type SpawnSession = {
  send(line: string): void;
  lines(): AsyncIterable<string>;
  kill(): void;
  unref(): void;
};
export type SpawnLines = (argv: string[], env: Record<string, string>) => SpawnSession;

export const GROK_PROBE_TIMEOUT_MS = 15_000;
export const GROK_ARGV_TAIL = ["agent", "--no-leader", "stdio"] as const;

function clamp01(n: number): number {
  return Math.min(Math.max(n, 0), 1);
}

/** Window name from Grok's billing period type, or derived from `start`/`end` for an unknown type. */
export function grokWindowName(type: string | undefined, start: string | undefined, end: string | undefined): string | null {
  if (type === "USAGE_PERIOD_TYPE_WEEKLY") return "7d";
  if (type === "USAGE_PERIOD_TYPE_DAILY") return "1d";
  if (type === "USAGE_PERIOD_TYPE_MONTHLY") return "30d";
  if (start === undefined || end === undefined) return null;
  const s = Date.parse(start);
  const e = Date.parse(end);
  if (!Number.isFinite(s) || !Number.isFinite(e)) return null;
  const hours = (e - s) / 3_600_000;
  if (!Number.isFinite(hours)) return null;
  if (hours >= 48) return `${Math.round(hours / 24)}d`;
  if (hours >= 1) return `${Math.round(hours)}h`;
  return `${Math.round(hours * 60)}m`;
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : undefined;
}

function parseBillingResult(result: unknown): { name: string; usedPct: number; resetsAt: number } | null {
  const resultRec = asRecord(result);
  const config = resultRec === undefined ? undefined : asRecord(resultRec.config);
  if (config === undefined) return null;
  const pct = config.creditUsagePercent;
  if (typeof pct !== "number" || !Number.isFinite(pct)) return null;
  const period = asRecord(config.currentPeriod) ?? {};
  const type = typeof period.type === "string" ? period.type : undefined;
  const start = typeof period.start === "string" ? period.start : undefined;
  const end = typeof period.end === "string" ? period.end : undefined;
  const name = grokWindowName(type, start, end);
  if (name === null) return null;
  const endStr = end ?? (typeof config.billingPeriodEnd === "string" ? config.billingPeriodEnd : undefined);
  if (endStr === undefined) return null;
  const resetsAt = Date.parse(endStr);
  if (!Number.isFinite(resetsAt)) return null;
  return { name, usedPct: clamp01(pct / 100), resetsAt };
}

/** Speaks the grok ACP stdio protocol: initialize, authenticate, then the private billing method. */
export async function readGrokBilling(o: {
  binary: string; env: Record<string, string>; spawn: SpawnLines; timeoutMs: number;
}): Promise<{ name: string; usedPct: number; resetsAt: number } | null> {
  let session: SpawnSession;
  try {
    session = o.spawn([o.binary, ...GROK_ARGV_TAIL], o.env);
  } catch {
    return null;
  }
  session.unref();

  const send = (id: number, method: string, params: Record<string, unknown>): void => {
    session.send(JSON.stringify({ id, method, params }));
  };

  const run = async (): Promise<{ name: string; usedPct: number; resetsAt: number } | null> => {
    const iterator = session.lines()[Symbol.asyncIterator]();
    send(1, "initialize", { protocolVersion: 1, clientCapabilities: {} });
    let pendingId = 1;
    for (;;) {
      const step = await iterator.next();
      if (step.done) return null;
      let msg: unknown;
      try {
        msg = JSON.parse(step.value);
      } catch {
        continue;
      }
      const rec = asRecord(msg);
      if (rec === undefined || rec.id !== pendingId) continue;
      if (rec.error !== undefined) return null;
      if (pendingId === 1) {
        pendingId = 2;
        send(2, "authenticate", { methodId: "cached_token" });
        continue;
      }
      if (pendingId === 2) {
        pendingId = 3;
        send(3, "_x.ai/billing", {});
        continue;
      }
      return parseBillingResult(rec.result);
    }
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), o.timeoutMs); });
  try {
    return await Promise.race([run(), timeout]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    session.kill();
  }
}

/** Production `SpawnLines`: a real child process speaking newline-delimited JSON-RPC over stdio. */
function processSpawn(): SpawnLines {
  return (argv, env) => {
    const child = spawnProcess(argv[0]!, argv.slice(1), { env, stdio: ["pipe", "pipe", "ignore"] });
    let buffer = "";
    const queue: string[] = [];
    let waiting: { resolve: (r: IteratorResult<string>) => void; reject: (e: unknown) => void } | undefined;
    let closed = false;
    const push = (chunk: string): void => {
      buffer += chunk;
      let idx: number;
      while ((idx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        if (waiting) {
          const { resolve } = waiting;
          waiting = undefined;
          resolve({ value: line, done: false });
        } else {
          queue.push(line);
        }
      }
    };
    child.stdout?.on("data", (chunk: Buffer) => push(chunk.toString("utf8")));
    child.on("close", () => {
      closed = true;
      if (waiting) {
        const { resolve } = waiting;
        waiting = undefined;
        resolve({ value: undefined as unknown as string, done: true });
      }
    });
    // A spawn failure (e.g. the binary is missing) fails the pending read instead of crashing the process.
    child.on("error", (err) => {
      closed = true;
      if (waiting) {
        const { reject } = waiting;
        waiting = undefined;
        reject(err);
      }
    });
    const iterable: AsyncIterable<string> = {
      [Symbol.asyncIterator]() {
        return {
          next(): Promise<IteratorResult<string>> {
            if (queue.length > 0) return Promise.resolve({ value: queue.shift()!, done: false });
            if (closed) return Promise.resolve({ value: undefined as unknown as string, done: true });
            return new Promise((resolve, reject) => { waiting = { resolve, reject }; });
          },
        };
      },
    };
    const onBeforeExit = (): void => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    };
    process.once("beforeExit", onBeforeExit);
    return {
      send(line) {
        try { child.stdin?.write(`${line}\n`); } catch { /* the child may already be gone */ }
      },
      lines() { return iterable; },
      kill() {
        process.removeListener("beforeExit", onBeforeExit);
        try { child.kill(); } catch { /* already exited */ }
      },
      unref() {
        child.unref();
        for (const stream of [child.stdin, child.stdout]) {
          const unrefable = stream as unknown as { unref?: () => void } | undefined;
          unrefable?.unref?.();
        }
      },
    };
  };
}

/** The grok `BudgetSource`: probes live billing over an injected `SpawnLines`, falling back to the configured budget. */
export function grok(billing: unknown, deps?: { spawn?: SpawnLines; binary?: string }): BudgetSource {
  const spawn = deps?.spawn ?? processSpawn();
  const binary = deps?.binary ?? "grok";
  const fallback = configured("grok", billing);
  return {
    runtime: "grok",
    async capture(store, env, codexHome, now) {
      const result = await readGrokBilling({ binary, env, spawn, timeoutMs: GROK_PROBE_TIMEOUT_MS });
      if (result !== null) {
        return { runtime: "grok", source: "cli", at: now, windows: [{ name: result.name, usedPct: result.usedPct, resetsAt: result.resetsAt }] };
      }
      return fallback.capture(store, env, codexHome, now);
    },
  };
}
