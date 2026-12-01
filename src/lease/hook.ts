import { existsSync, readFileSync } from "node:fs";
import { homedir as osHomedir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join, resolve } from "node:path";
import { loadConfig } from "../config/load.ts";
import type { Config } from "../config/schema.ts";
import { leaseDbPath } from "../config/home.ts";
import { controllerCheckout } from "../inbox/controller.ts";
import { appendBypassEvent } from "./coverage.ts";
import { configuredCommands, matchHeavyCommand, type ConfiguredCommand } from "./match.ts";
import type { BypassEvent } from "./coverage.ts";
import { bootId as systemBootId, procStart } from "../runner/procs.ts";
import { openStore } from "../store/sqlite.ts";
import { shellQuoteArgv } from "../runtimes/runtime.ts";

export type LeaseHookStrategy = "deny" | "grant";
export type HeldGrant = { ownerKey: string; runId: string | null; holderPid: number; holderStart: string; bootId: string; leaseId?: number };
export type HeldLeaseReader = (checkout: string, command: string) => HeldGrant[];
export type HookDecision =
  | { kind: "silent" }
  | { kind: "deny"; commands: string[]; json: string; events: BypassEvent[] }
  | { kind: "rewrite"; json: string; events?: BypassEvent[] }
  | { kind: "pass"; commands: string[]; events: BypassEvent[] };

export function denyReason(commands: string): string {
  return `No granted CPU lease for ${commands}. Call lease_acquire with that command, then lease_poll until granted, run it once, and lease_release. workflow.lease_hook is deny. There is no CLI acquire command.`;
}

export function backgroundReason(commands: string): string {
  return `No granted CPU lease for ${commands}. This command is backgrounded with &. The wrapper would release the lease when the shell exits, before the command finishes. Run it in the foreground: call lease_acquire with that command, then lease_poll until granted, run it once, and lease_release. There is no CLI acquire command.`;
}

function obj(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function commandFields(payload: unknown): { tool: unknown; command: unknown; toolUseId?: string; cwd?: string; input?: Record<string, unknown> } {
  const root = obj(payload) ?? {};
  const input = obj(root.tool_input) ?? obj(root.toolInput);
  const toolUseId = typeof root.tool_use_id === "string" ? root.tool_use_id : undefined;
  return {
    tool: root.tool_name ?? root.toolName,
    command: input?.command,
    input,
    ...(toolUseId ? { toolUseId } : {}),
    ...(typeof root.cwd === "string" ? { cwd: root.cwd } : {}),
  };
}
function hookJson(decision: "deny" | "allow", reason?: string, input?: Record<string, unknown>): string {
  return JSON.stringify({ hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: decision,
    ...(reason === undefined ? {} : { permissionDecisionReason: reason }),
    ...(input === undefined ? {} : { updatedInput: input }),
  } });
}

export function decideLeaseHook(input: {
  payload: unknown; strategy: LeaseHookStrategy; configured: ConfiguredCommand[]; env: Record<string, string>;
  readGrants: HeldLeaseReader; ancestors: Array<{ pid: number; start: string }>; procStart: (pid: number) => string | null; bootId: string | null;
  /** True when live holder `pid` is the process that sent this hook (the daemon's peer check, #383). */
  callerHolds?: (pid: number) => boolean;
  execPath: string; scriptPath: string; checkout?: string; now?: number;
}): HookDecision {
  const fields = commandFields(input.payload);
  if (fields.tool !== "Bash" || typeof fields.command !== "string" || !fields.command) return { kind: "silent" };
  const match = matchHeavyCommand(fields.command, input.configured);
  if (!match.matched) return { kind: "silent" };
  const commands = match.commands.map(c => c.raw);
  const runId = input.env.MAESTRO_RUN_ID || null;
  const checkout = input.checkout ?? fields.cwd ?? "";
  const bootId = input.bootId;
  const coveringGrant = (command: string): HeldGrant | undefined => bootId === null ? undefined : input.readGrants(checkout, command).find(row => {
    const live = row.bootId === bootId && input.procStart(row.holderPid) === row.holderStart;
    const belongsToCaller = runId
      ? row.ownerKey === `run:${runId}` && row.runId === runId
      : input.ancestors.some(a => a.pid === row.holderPid && a.start === row.holderStart);
    // Checked after liveness, so a matching pid is the very holder process, not a reused one.
    return live && (belongsToCaller || (!runId && input.callerHolds?.(row.holderPid) === true));
  });
  const grantsByCommand = bootId === null ? [] : commands.map(command => coveringGrant(command));
  const covered = bootId !== null && grantsByCommand.every(grant => grant !== undefined);
  if (covered) {
    const events: BypassEvent[] = commands.map(command => ({ at: input.now ?? Date.now(), runtime: "claude" as const, outcome: "passed" as const, checkout, command, runId, toolUseId: fields.toolUseId }));
    const leaseId = grantsByCommand[0]?.leaseId;
    if (leaseId !== undefined && !match.background) {
      const wrapperArgs = [input.execPath, input.scriptPath, "lease", "exec", "--attach", String(leaseId), ...(fields.toolUseId ? ["--tool-use-id", fields.toolUseId] : []), "--", fields.command];
      return { kind: "rewrite", json: hookJson("allow", undefined, { ...fields.input, command: shellQuoteArgv(wrapperArgs) }), events };
    }
    return { kind: "pass", commands, events };
  }
  if (input.strategy === "deny" || match.background) {
    const reason = input.strategy === "grant" && match.background
      ? backgroundReason(commands.join(", "))
      : denyReason(commands.join(", "));
    return { kind: "deny", commands, json: hookJson("deny", reason), events: commands.map(command => ({ at: input.now ?? Date.now(), runtime: "claude", outcome: "denied", checkout, command, runId, toolUseId: fields.toolUseId })) };
  }
  const wrapperArgs = [input.execPath, input.scriptPath, "lease", "exec", ...(fields.toolUseId ? ["--tool-use-id", fields.toolUseId] : []), "--", fields.command];
  return { kind: "rewrite", json: hookJson("allow", undefined, { ...fields.input, command: shellQuoteArgv(wrapperArgs) }) };
}

/**
 * True when an explicit grant stored under `commandKey` covers the matched heavy command `command`.
 * `lease_acquire` stores the whole requested line (normalized whitespace), which may be a compound
 * such as `mix deps.get && mix test <file>`, while the hook checks each heavy segment of the Bash line
 * on its own (#335). A grant covers a segment when its key is that segment, or when the key's own
 * heavy segments include it.
 */
export function grantCoversCommand(commandKey: string, command: string, configured: ConfiguredCommand[]): boolean {
  if (commandKey === command) return true;
  const match = matchHeavyCommand(commandKey, configured);
  return match.matched && match.commands.some(c => c.raw === command);
}

export function ancestors(pid: number, startFor: (pid: number) => string | null): Array<{ pid: number; start: string }> {
  const out: Array<{ pid: number; start: string }> = [];
  let child = pid;
  for (let i = 0; i < 16; i++) {
    let stat: string;
    try { stat = readFileSync(`/proc/${child}/stat`, "utf8"); } catch { break; }
    const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const parent = Number(rest[1]);
    if (!Number.isInteger(parent) || parent <= 1) break;
    const start = startFor(parent);
    if (start === null) break;
    out.push({ pid: parent, start });
    child = parent;
  }
  return out;
}

type HookOptions = {
  payload: unknown; cwd: string; env: Record<string, string>;
  strategy?: LeaseHookStrategy; configured?: ConfiguredCommand[];
  loadConfig?: (cwd: string, env?: Record<string, string>) => Config;
  readGrants?: HeldLeaseReader; now?: () => number; deadlineMs?: number;
  ancestors?: Array<{ pid: number; start: string }>; procStart?: (pid: number) => string | null;
  callerHolds?: (pid: number) => boolean;
  bootId?: string | null; execPath?: string; scriptPath?: string;
  appendEvent?: (event: BypassEvent) => void; homedir?: () => string;
  openStore?: typeof openStore;
  checkout?: string;
  stdin?: unknown; stdout?: { write(value: string): unknown }; stderr?: { write(value: string): unknown };
};

export function runLeaseHook(options: HookOptions): { exitCode: number; stdout: string; stderr: string } {
  const finish = (exitCode: number, stdout: string, stderr: string) => {
    if (stdout) options.stdout?.write(stdout);
    if (stderr) options.stderr?.write(stderr);
    return { exitCode, stdout, stderr };
  };
  let store: ReturnType<typeof openStore> | undefined;
  const open = options.openStore ?? openStore;
  try {
    const payload = typeof options.payload === "string" ? JSON.parse(options.payload || "null") as unknown : options.payload;
    const fields = commandFields(payload);
    if (fields.tool !== "Bash" || typeof fields.command !== "string" || !fields.command) return finish(0, "", "");
    const selected = fields.cwd ? resolve(fields.cwd) : resolve(options.cwd);
    const load = options.loadConfig ?? loadConfig;
    const config = load(selected, options.env);
    const strategy = options.strategy ?? config!.workflow.lease_hook;
    const configured = options.configured ?? configuredCommands(config!);
    const match = matchHeavyCommand(fields.command, configured);
    if (!match.matched) return finish(0, "", "");
    const runId = options.env.MAESTRO_RUN_ID || null;
    const home = options.homedir ?? osHomedir;
    let checkout: string;
    let leasePath: string;
    if (options.readGrants) {
      checkout = selected;
      leasePath = "";
    } else if (runId) {
      store = open(join(config.dir, "maestro.db"));
      const run = store.getRun(runId);
      if (!run) throw new Error(`run ${runId} not found`);
      checkout = run.checkout;
      leasePath = leaseDbPath(options.env, home);
    } else {
      checkout = options.checkout ?? controllerCheckout(selected);
      leasePath = leaseDbPath(options.env, home);
    }
    const currentBoot = options.bootId === undefined ? systemBootId() : options.bootId;
    if (currentBoot === null) throw new Error("boot id unavailable");
    const proc = options.procStart ?? procStart;
    const walk = options.ancestors ?? ancestors(process.pid, proc);
    const started = (options.now ?? Date.now)();
    const reader: HeldLeaseReader = options.readGrants ?? ((pathCheckout, command) => {
      if (!existsSync(leasePath)) return [];
      const db = new DatabaseSync(leasePath, { readOnly: true, timeout: 0 });
      try {
        const rows = db.prepare("SELECT id, owner_key, run_id, command_key, holder_pid, holder_start, boot_id FROM lease WHERE kind='explicit' AND state='granted' AND checkout=?").all(pathCheckout) as Array<Record<string, unknown>>;
        if ((options.now ?? Date.now)() - started > (options.deadlineMs ?? 500)) throw new Error("snapshot deadline exceeded");
        return rows.filter(row => grantCoversCommand(String(row.command_key), command, configured) && row.boot_id === currentBoot && proc(Number(row.holder_pid)) === String(row.holder_start)).map(row => ({ ownerKey: String(row.owner_key), runId: row.run_id == null ? null : String(row.run_id), holderPid: Number(row.holder_pid), holderStart: String(row.holder_start), bootId: String(row.boot_id), leaseId: Number(row.id) }));
      } finally { db.close(); }
    });
    const scriptPath = options.scriptPath ?? process.argv[1];
    if (!scriptPath) throw new Error("CLI script path unavailable");
    const result = decideLeaseHook({ payload, strategy, configured, env: options.env, readGrants: (pathCheckout, command) => {
      const rows = reader(pathCheckout, command);
      if ((options.now ?? Date.now)() - started > (options.deadlineMs ?? 500)) throw new Error("snapshot deadline exceeded");
      return rows;
    }, ancestors: walk, ...(options.callerHolds ? { callerHolds: options.callerHolds } : {}),
      bootId: currentBoot, procStart: proc, execPath: options.execPath ?? process.execPath,
      scriptPath, checkout,
      now: (options.now ?? Date.now)() });
    if (result.kind === "silent") return finish(0, "", "");
    const events = result.events;
    if (events && events.length) {
      if (!options.appendEvent && !store) {
        try {
          store = open(join(config.dir, "maestro.db"));
        } catch { /* Event accounting is best effort after the decision is fixed. */ }
      }
      for (const event of events) {
        try {
          if (options.appendEvent) options.appendEvent(event);
          else if (store) appendBypassEvent(store, event);
        } catch { /* Accounting is best effort after the decision is fixed. */ }
      }
    }
    if (result.kind === "rewrite") return finish(0, result.json, "");
    return result.kind === "deny" ? finish(0, result.json, "") : finish(0, "", "");
  } catch (error) {
    return finish(0, "", `lease hook failed open: ${error instanceof Error ? error.message : String(error)}\n`);
  } finally {
    try { store?.close(); } catch { /* Closing accounting storage cannot change the hook decision. */ }
  }
}
